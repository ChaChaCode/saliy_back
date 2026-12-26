import {
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { Cron, CronExpression } from '@nestjs/schedule';
import { firstValueFrom } from 'rxjs';
import * as countries from 'i18n-iso-countries';
import { OrderStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { assessDispatch, canRecreateCdekWaybill, dispatchFingerprint, dispatchExclusionReason, cdekDispatchReason, latestCdekStatus } from './cdek-dispatch.util';
import {
  cdekCountries,
  deliveryTypesFor,
  isCdekCountry,
} from './cdek-countries';

@Injectable()
export class DeliveryService {
  async verifyDispatch(order: any, fresh = false) {
    let fingerprint = dispatchFingerprint(order);
    const key = `cdek_dispatch:${order.orderNumber}`;
    const denied = (reason: string) => ({
      allowed: false,
      reason,
      cdekNumber: null as string | null,
      checkedAt: new Date().toISOString(),
      fingerprint,
      carrierStatus: this.describeCdekWaybill(order.cdekStatus, order.cdekStatusName),
    });
    const excluded = dispatchExclusionReason(order);
    if (excluded) return { ...denied(excluded), checkedAt: null };
    if (!fresh) {
      const cache = await this.prisma.setting.findUnique({ where: { key } });
      if (cache) {
        try {
          const value = JSON.parse(cache.value);
          if (value.fingerprint === fingerprint && Date.now() - Date.parse(value.checkedAt) < 20 * 60000) {
            if (!value.allowed && value.reason === 'Накладная не в статусе CREATED' && order.cdekStatus) {
              return { ...value, reason: cdekDispatchReason({code: order.cdekStatus, name: order.cdekStatusName}) || value.reason };
            }
            return value;
          }
        } catch { /* Recheck invalid cache. */ }
      }
      return { ...denied('Проверка СДЭК ожидается или устарела; повторите выгрузку через несколько минут'), carrierStatus: undefined };
    }
    let result = denied('Не удалось сверить накладную в СДЭК');
    try {
      const remote = await this.cdekRequest<any>('GET', `/orders/${order.cdekUuid}`);
      const entity = remote.entity;
      if (entity?.uuid === order.cdekUuid && entity.number === order.orderNumber &&
        entity.cdek_number && (!order.cdekNumber || String(entity.cdek_number) === order.cdekNumber)) {
        const status = latestCdekStatus(entity.statuses);
        if (status?.code) result.carrierStatus = this.describeCdekWaybill(status.code, status.name);
      }
      await this.reconcilePickupAlias(order, remote);
      fingerprint = dispatchFingerprint(order);
      const reason = assessDispatch(order, remote);
      result = { ...result, fingerprint, allowed: !reason, reason: reason || 'Сверено с СДЭК', cdekNumber: reason ? null : String(remote.entity.cdek_number) };
    } catch { /* Failed verification never permits printing. */ }
    await this.prisma.setting.upsert({ where: { key }, create: { key, value: JSON.stringify(result) }, update: { value: JSON.stringify(result) } });
    return result;
  }

  private describeCdekWaybill(code: string | null, name?: string | null) {
    if (!code) return null;

    const atSenderWarehouse = ['RECEIVED_AT_SHIPMENT_WAREHOUSE', 'READY_FOR_SHIPMENT_IN_SENDER_CITY'].includes(code);
    return {
      name: (atSenderWarehouse && cdekDispatchReason({ code })) || this.cdekStatusNames[code] || name || code,
      handedOver: atSenderWarehouse || this.isCdekShipped(code),
      canRecreate: canRecreateCdekWaybill(code),
    };
  }

  private async reconcilePickupAlias(order: any, remote: any): Promise<void> {
    const entity = remote.entity;
    if (order.deliveryType !== 'CDEK_PICKUP' || !order.pickupPoint || !entity?.delivery_point ||
      order.pickupPoint === entity.delivery_point || !entity.cdek_number || entity.uuid !== order.cdekUuid || entity.number !== order.orderNumber) return;
    const oldPoints = await this.cdekRequest<any[]>('GET', `/deliverypoints?code=${encodeURIComponent(order.pickupPoint)}`);
    const oldPoint = oldPoints.find(p => p.code === order.pickupPoint);
    if (oldPoint?.status !== 'CLOSED') return;
    const newPoints = await this.cdekRequest<any[]>('GET', `/deliverypoints?code=${encodeURIComponent(entity.delivery_point)}`);
    const newPoint = newPoints.find(p => p.code === entity.delivery_point);
    const normalize = (address: string) => address.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
    if (oldPoint?.status !== 'CLOSED' || newPoint?.status !== 'ACTIVE' ||
      !oldPoint.location?.address || !newPoint.location?.address ||
      normalize(oldPoint.location.address) !== normalize(newPoint.location.address) ||
      !oldPoint.location.city_code || oldPoint.location.city_code !== newPoint.location.city_code ||
      oldPoint.location.country_code !== newPoint.location.country_code ||
      (order.cdekCityCode && order.cdekCityCode !== newPoint.location.city_code)) return;
    const previousCode = order.pickupPoint;
    const changed = await this.prisma.order.updateMany({
      where: { id: order.id, cdekUuid: order.cdekUuid, pickupPoint: previousCode, updatedAt: order.updatedAt },
      data: { pickupPoint: newPoint.code, ...(order.cdekNumber ? {} : { cdekNumber: String(entity.cdek_number) }) },
    });
    if (!changed.count) throw new Error('Заказ изменился во время проверки ПВЗ');
    const current = await this.prisma.order.findUnique({ where: { id: order.id }, include: { items: true } });
    if (!current) throw new Error('Заказ не найден после обновления ПВЗ');
    Object.assign(order, current);
    this.logger.log(`СДЭК заменил код ПВЗ ${previousCode} на ${newPoint.code} по тому же адресу для ${order.orderNumber}`);
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'reconcile-cdek-dispatch', waitForCompletion: true })
  async reconcileDispatch() {
    const cancelled = await this.prisma.order.findMany({ where: { status: { in: ['CANCELLED', 'REFUNDED'] }, cdekUuid: { not: null } }, take: 20 });
    for (const order of cancelled) {
      try {
        const remote = await this.cdekRequest<any>('GET', `/orders/${order.cdekUuid}`);
        if (!['CREATED', 'REMOVED', 'INVALID'].includes(remote.entity?.statuses?.[0]?.code)) continue;
        await this.deleteCdekOrder(order.cdekUuid!);
        await this.prisma.order.updateMany({ where: { id: order.id, cdekUuid: order.cdekUuid, status: { in: ['CANCELLED', 'REFUNDED'] } }, data: { cdekUuid: null, cdekNumber: null, cdekStatus: 'REMOVED', cdekStatusName: 'Удалён' } });
      } catch (error: any) { this.logger.warn(`Удаление накладной ${order.orderNumber} не подтверждено: ${error.message}`); }
    }
    const orders = await this.prisma.order.findMany({ where: { status: { in: ['CONFIRMED', 'PROCESSING'] }, isPaid: true, inventoryReleased: false, cdekUuid: { not: null } }, include: { items: true } });
    const records = await this.prisma.setting.findMany({ where: { key: { startsWith: 'cdek_dispatch:' } } });
    const dates = new Map(records.map(r => { try { return [r.key, Date.parse(JSON.parse(r.value).checkedAt) || 0] as const; } catch { return [r.key, 0] as const; } }));
    orders.sort((a,b) => (dates.get(`cdek_dispatch:${a.orderNumber}`) || 0) - (dates.get(`cdek_dispatch:${b.orderNumber}`) || 0));
    for (const order of orders.slice(0, 50)) await this.verifyDispatch(order, true);
  }
  private readonly logger = new Logger(DeliveryService.name);
  private cdekToken: string | null = null;
  private cdekTokenExpiresAt: number = 0;

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    // Регистрируем локали для разных языков
    countries.registerLocale(require('i18n-iso-countries/langs/ru.json'));
    countries.registerLocale(require('i18n-iso-countries/langs/en.json'));
    countries.registerLocale(require('i18n-iso-countries/langs/pl.json'));
  }

  /**
   * Получить базовый URL CDEK API в зависимости от режима
   */
  private getCdekApiUrl(): string {
    const isTestMode = this.configService.get<string>('CDEK_TEST_MODE') === 'true';
    return isTestMode
      ? 'https://api.edu.cdek.ru/v2'
      : 'https://api.cdek.ru/v2';
  }

  /**
   * Получить креденшелы CDEK в зависимости от режима
   */
  private getCdekCredentials() {
    const isTestMode = this.configService.get<string>('CDEK_TEST_MODE') === 'true';

    if (isTestMode) {
      return {
        clientId: this.configService.get<string>('CDEK_CLIENT_ID_TEST'),
        clientSecret: this.configService.get<string>('CDEK_CLIENT_SECRET_TEST'),
      };
    }

    return {
      clientId: this.configService.get<string>('CDEK_CLIENT_ID'),
      clientSecret: this.configService.get<string>('CDEK_CLIENT_SECRET'),
    };
  }

  /**
   * Получить токен доступа CDEK (с кэшированием)
   */
  private async getCdekToken(): Promise<string> {
    // Проверяем, есть ли действующий токен
    if (this.cdekToken && Date.now() < this.cdekTokenExpiresAt) {
      return this.cdekToken;
    }

    const { clientId, clientSecret } = this.getCdekCredentials();
    const apiUrl = this.getCdekApiUrl();

    try {
      const params = new URLSearchParams();
      params.append('grant_type', 'client_credentials');
      params.append('client_id', clientId || '');
      params.append('client_secret', clientSecret || '');

      const response = await firstValueFrom(
        this.httpService.post(
          `${apiUrl}/oauth/token`,
          params,
          {
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
            },
          },
        ),
      );

      this.cdekToken = response.data.access_token;
      // Токен действителен 3600 секунд, обновим за 5 минут до истечения
      this.cdekTokenExpiresAt = Date.now() + (response.data.expires_in - 300) * 1000;

      this.logger.log('CDEK token получен успешно');
      return this.cdekToken as string;
    } catch (error) {
      this.logger.error('Ошибка получения CDEK токена:', error.message);
      throw new Error('Не удалось получить токен CDEK API');
    }
  }

  /**
   * Выполнить запрос к CDEK API с авторизацией
   */
  private async cdekRequest<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    endpoint: string,
    data?: any,
  ): Promise<T> {
    const token = await this.getCdekToken();
    const apiUrl = this.getCdekApiUrl();

    try {
      const response = await firstValueFrom(
        this.httpService.request({
          method,
          url: `${apiUrl}${endpoint}`,
          data,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
        }),
      );

      return response.data;
    } catch (error: any) {
      const status = error.response?.status;
      const body = error.response?.data;
      this.logger.error(
        `Ошибка запроса к CDEK API (${method} ${endpoint}): ${status} ${error.message}` +
          (body ? ` | body: ${JSON.stringify(body)}` : ''),
      );
      throw error;
    }
  }

  /**
   * Получить список всех стран с поддержкой типов доставки
   * Страны со СДЭК (см. cdek-countries.ts) отображаются первыми
   */
  // deliveryTypes совпадает с GET /orders/delivery-options: почта (STANDARD)
  // доступна в любой стране, самовывоз СДЭК — дополнительно в странах СДЭК.
  getCountries(lang: string = 'ru') {
    const allCodes = Object.keys(countries.getAlpha2Codes());
    const priorityCountries = cdekCountries();

    const allCountriesList = allCodes.map((code) => {
      const name = countries.getName(code, lang) || code;

      return {
        code,
        name,
        deliveryTypes: deliveryTypesFor(code),
      };
    });

    // Разделяем на приоритетные (страны СДЭК) и остальные
    const priority = allCountriesList.filter((country) =>
      priorityCountries.includes(country.code),
    );
    const others = allCountriesList.filter(
      (country) => !priorityCountries.includes(country.code),
    );

    return {
      countries: [...priority, ...others],
    };
  }

  /**
   * Получить информацию о конкретной стране
   */
  getCountryInfo(countryCode: string, lang: string = 'ru') {
    const name = countries.getName(countryCode, lang);

    if (!name) {
      return null;
    }

    return {
      code: countryCode,
      name,
      deliveryTypes: deliveryTypesFor(countryCode),
    };
  }

  /**
   * Проверить, поддерживает ли страна доставку CDEK
   */
  isCdekSupported(countryCode: string): boolean {
    return isCdekCountry(countryCode);
  }

  /**
   * Получить список регионов страны из CDEK
   */
  async getCdekRegions(countryCode: string) {
    try {
      const response = await this.cdekRequest<any>(
        'GET',
        `/location/regions?country_codes=${countryCode}&size=1000`,
      );

      return {
        regions: response.map((region: any) => ({
          code: region.region_code,
          name: region.region,
          countryCode: region.country_code,
        })),
      };
    } catch (error) {
      this.logger.error('Ошибка получения регионов CDEK:', error);
      return { regions: [] };
    }
  }

  /**
   * Получить список городов региона из CDEK
   */
  async getCdekCities(countryCode: string, regionCode?: number, search?: string) {
    try {
      let url = `/location/cities?country_codes=${countryCode}&size=1000`;

      if (regionCode) {
        url += `&region_code=${regionCode}`;
      }

      if (search) {
        url += `&city=${encodeURIComponent(search)}`;
      }

      const response = await this.cdekRequest<any>('GET', url);

      return {
        cities: response.map((city: any) => ({
          code: city.code,
          name: city.city,
          regionCode: city.region_code,
          region: city.region,
          countryCode: city.country_code,
        })),
      };
    } catch (error) {
      this.logger.error('Ошибка получения городов CDEK:', error);
      return { cities: [] };
    }
  }

  /**
   * Получить список пунктов выдачи CDEK в городе
   */
  async getCdekPickupPoints(cityCode: number) {
    try {
      const response = await this.cdekRequest<any>(
        'GET',
        `/deliverypoints?city_code=${cityCode}&type=PVZ`,
      );

      return {
        points: response.map((point: any) => ({
          code: point.code,
          name: point.name,
          address: `${point.location.address_full}`,
          city: point.location.city,
          coordinates: [
            point.location.longitude,
            point.location.latitude,
          ],
          workTime: point.work_time,
          phones: point.phones?.map((p: any) => p.number) || [],
          isDressingRoom: point.is_dressing_room || false,
          haveCashless: point.have_cashless || false,
        })),
      };
    } catch (error) {
      this.logger.error('Ошибка получения пунктов выдачи CDEK:', error);
      return { points: [] };
    }
  }

  /**
   * Получить данные одного ПВЗ CDEK по его коду (например "CHEL47").
   * Возвращает читаемый адрес/город пункта, либо null, если не найден.
   * Используется при оформлении заказа-самовывоза, чтобы сохранить адрес ПВЗ.
   */
  async getCdekPickupPointByCode(code: string): Promise<{
    code: string;
    name: string;
    addressFull: string;
    city: string;
    region: string | null;
    postalCode: string | null;
  } | null> {
    try {
      const response = await this.cdekRequest<any>(
        'GET',
        `/deliverypoints?code=${encodeURIComponent(code)}`,
      );
      const point = Array.isArray(response) ? response[0] : null;
      if (!point) {
        this.logger.warn(`CDEK: ПВЗ с кодом ${code} не найден`);
        return null;
      }
      return {
        code: point.code,
        name: point.name,
        addressFull: point.location?.address_full || point.location?.address || '',
        city: point.location?.city || '',
        region: point.location?.region || null,
        postalCode: point.location?.postal_code || null,
      };
    } catch (error: any) {
      this.logger.error(`Ошибка получения ПВЗ CDEK ${code}: ${error.message}`);
      return null;
    }
  }

  /**
   * Рассчитать стоимость доставки CDEK.
   * Сначала пробуем точечно тариф «Посылка склад-склад» (по умолчанию код 136 — переопределяется через env CDEK_PICKUP_TARIFF_CODE).
   * Если тариф недоступен для маршрута — фоллбэк на список тарифов /calculator/tarifflist.
   */
  async calculateCdekDeliveryPrice(
    cityCode: number,
    weight: number = 500,
    currency: string = 'RUB',
  ) {
    try {
      const warehouseCityCode = parseInt(
        this.configService.get<string>('CDEK_WAREHOUSE_CITY_CODE') || '9220',
      );
      // Опциональный код конкретного ПВЗ-отправителя (например "MSK123")
      // Нужен для тарифа «склад-склад» — без него CDEK вернёт err_pvz_with_tariff_mistake.
      const senderPickupPointCode = this.configService.get<string>(
        'CDEK_SENDER_PICKUP_POINT',
      );

      const fromLocation: any = { code: warehouseCityCode };
      if (senderPickupPointCode) {
        fromLocation.address = senderPickupPointCode;
      }

      const baseRequest = {
        from_location: fromLocation,
        to_location: { code: cityCode },
        packages: [{ weight, length: 30, width: 20, height: 10 }],
      };

      // 1. ТОЧЕЧНЫЙ запрос тарифа 136 «Посылка склад-склад»
      // По доке CDEK эндпоинт /calculator/tariff требует "type" (1=ИМ, 2=Доставка) и tariff_code.
      // Иначе возвращает 400.
      const pickupTariffCode = parseInt(
        this.configService.get<string>('CDEK_PICKUP_TARIFF_CODE') || '136',
      );
      try {
        const direct = await this.cdekRequest<any>(
          'POST',
          '/calculator/tariff',
          {
            type: 1, // 1 — заказы интернет-магазина
            currency: 1, // 1 = RUB
            lang: 'rus',
            tariff_code: pickupTariffCode,
            ...baseRequest,
          },
        );
        if (typeof direct?.delivery_sum === 'number' && direct.delivery_sum >= 0) {
          this.logger.log(
            `CDEK direct tariff ${pickupTariffCode}: ${direct.delivery_sum} ₽` +
              (direct.period_min ? ` (${direct.period_min}-${direct.period_max} дн.)` : ''),
          );
          return {
            pickup: {
              tariffCode: pickupTariffCode,
              tariffName: 'Посылка склад-склад',
              tariffDescription: direct.tariff_description || '',
              deliverySum: direct.delivery_sum,
              periodMin: direct.period_min,
              periodMax: direct.period_max,
              calendarMin: direct.calendar_min,
              calendarMax: direct.calendar_max,
              currency,
            },
            courier: null,
          };
        }
      } catch (error: any) {
        this.logger.log(
          `CDEK direct tariff ${pickupTariffCode} недоступен — fallback на tarifflist`,
        );
      }

      // 2. ФОЛБЭК: список всех доступных тарифов
      this.logger.log(`CDEK запрос тарифов: ${JSON.stringify(baseRequest)}`);

      const tariffList = await this.cdekRequest<any>(
        'POST',
        '/calculator/tarifflist',
        baseRequest,
      );

      this.logger.log(
        `CDEK тарифы получены: ${tariffList.tariff_codes?.length || 0} тарифов`,
      );
      // Если 0 тарифов — логируем сырой ответ, чтобы понять что вернул CDEK (errors / nothing)
      if (!tariffList.tariff_codes?.length) {
        this.logger.warn(
          `CDEK не вернул тарифов. Сырой ответ: ${JSON.stringify(tariffList)}`,
        );
      }

      // Фильтруем тарифы по типу доставки
      const tariffs = tariffList.tariff_codes || [];

      // Определяем тип тарифа по названию — коды между типами пересекаются.
      const nameOf = (t: any) =>
        typeof t.tariff_name === 'string' ? t.tariff_name : '';

      // Идеальный pickup — «склад-склад». Запасной — любой «*-склад» (последняя нога до ПВЗ).
      // \b в JS-regex не работает с кириллицей без флага u, поэтому используем endsWith / прямые проверки.
      const isStrictPickup = (t: any) => /склад-склад/i.test(nameOf(t));
      const isToWarehouse = (t: any) =>
        /-склад$|-склад[\s.,;]/i.test(nameOf(t).trim());

      // Курьер — «*-дверь» / «*-постамат».
      const isCourier = (t: any) =>
        /-двер[ьи]$|-двер[ьи][\s.,;]|-постамат/i.test(nameOf(t).trim());

      const cheapest = (list: any[]) =>
        list.length
          ? list.reduce((min, c) =>
              c.delivery_sum < min.delivery_sum ? c : min,
            )
          : undefined;

      // pickup: сначала строго «склад-склад», иначе любой тариф ДО склада (ПВЗ)
      let pickupTariff = cheapest(tariffs.filter(isStrictPickup));
      if (!pickupTariff) {
        pickupTariff = cheapest(tariffs.filter(isToWarehouse));
      }

      // courier: самый дешёвый «*-дверь»/«*-постамат»
      const courierTariff = cheapest(tariffs.filter(isCourier));

      if (!pickupTariff && tariffs.length > 0) {
        this.logger.warn(
          `CDEK: ни «склад-склад», ни «*-склад» не найдены среди ${tariffs.length} тарифов. Тарифы: ${tariffs
            .map((t: any) => `${t.tariff_code}=${t.tariff_name}`)
            .join(', ')}`,
        );
      }

      return {
        pickup: pickupTariff
          ? {
              tariffCode: pickupTariff.tariff_code,
              tariffName: pickupTariff.tariff_name,
              tariffDescription: pickupTariff.tariff_description,
              deliverySum: pickupTariff.delivery_sum,
              periodMin: pickupTariff.period_min,
              periodMax: pickupTariff.period_max,
              calendarMin: pickupTariff.calendar_min,
              calendarMax: pickupTariff.calendar_max,
              currency,
            }
          : null,
        courier: courierTariff
          ? {
              tariffCode: courierTariff.tariff_code,
              tariffName: courierTariff.tariff_name,
              tariffDescription: courierTariff.tariff_description,
              deliverySum: courierTariff.delivery_sum,
              periodMin: courierTariff.period_min,
              periodMax: courierTariff.period_max,
              calendarMin: courierTariff.calendar_min,
              calendarMax: courierTariff.calendar_max,
              currency,
            }
          : null,
      };
    } catch (error) {
      this.logger.error('Ошибка расчёта стоимости доставки CDEK:', error);
      if (error.response?.data) {
        this.logger.error(
          'CDEK API ответ:',
          JSON.stringify(error.response.data),
        );
      }
      throw error;
    }
  }

  /**
   * Создать заказ в CDEK
   */
  async createCdekOrder(orderData: {
    orderNumber: string;
    deliveryType: 'CDEK_PICKUP' | 'CDEK_COURIER';
    recipient: {
      firstName: string;
      lastName: string;
      phone: string;
      email?: string;
    };
    address: {
      cityCode: number;
      street?: string;
      apartment?: string;
      postalCode?: string;
      pickupPointCode?: string; // Код ПВЗ для самовывоза
    };
    items: Array<{
      name: string;
      sku: string;
      quantity: number;
      price: number;
      weight: number; // в граммах
    }>;
    comment?: string;
  }): Promise<{ uuid: string; cdekNumber: string | null }> {
    try {
      // Определяем тариф в зависимости от типа доставки
      // Код 136 - Посылка склад-склад (ПВЗ)
      // Код 137 - Посылка склад-дверь (курьер)
      const tariffCode = orderData.deliveryType === 'CDEK_PICKUP' ? 136 : 137;

      const warehouseCityCode = parseInt(
        this.configService.get<string>('CDEK_WAREHOUSE_CITY_CODE') || '9220',
      );

      // Фиксированный вес посылки 500г (синхронно с расчётом цены в OrdersService)
      const packages = [
        {
          number: '1',
          weight: 500,
          length: 30,
          width: 20,
          height: 10,
          items: orderData.items.map((item) => ({
            name: item.name,
            ware_key: item.sku,
            payment: { value: 0 }, // Оплата при получении = 0 (предоплата)
            cost: item.price,
            weight: item.weight || 200,
            amount: item.quantity,
          })),
        },
      ];

      // Формируем to_location
      const toLocation: any = {
        code: orderData.address.cityCode,
      };

      // Для курьерской доставки добавляем адрес
      if (orderData.deliveryType === 'CDEK_COURIER') {
        if (orderData.address.street) {
          toLocation.address = orderData.address.street;
        }
        if (orderData.address.apartment) {
          toLocation.address += `, кв. ${orderData.address.apartment}`;
        }
      }

      const requestBody: any = {
        number: orderData.orderNumber,
        tariff_code: tariffCode,
        comment: orderData.comment || `Заказ ${orderData.orderNumber}`,
        sender: {
          company: this.configService.get<string>('CDEK_SENDER_NAME') || 'SALIY',
          name: this.configService.get<string>('CDEK_SENDER_NAME') || 'SALIY',
          phones: [
            {
              number:
                this.configService.get<string>('CDEK_SENDER_PHONE') ||
                '+375291234567',
            },
          ],
        },
        recipient: {
          name: `${orderData.recipient.firstName} ${orderData.recipient.lastName}`,
          phones: [{ number: orderData.recipient.phone }],
          email: orderData.recipient.email,
        },
        packages,
      };

      // Отправитель: если задан конкретный ПВЗ сдачи (CDEK_SENDER_PICKUP_POINT) —
      // используем shipment_point (CDEK сам определит город по ПВЗ). Иначе —
      // from_location по коду города склада.
      const senderPickupPoint = this.configService.get<string>(
        'CDEK_SENDER_PICKUP_POINT',
      );
      if (senderPickupPoint) {
        requestBody.shipment_point = senderPickupPoint;
      } else {
        requestBody.from_location = { code: warehouseCityCode };
      }

      // Для ПВЗ отправляем ТОЛЬКО delivery_point (без to_location)
      // Для курьера отправляем ТОЛЬКО to_location (без delivery_point)
      if (
        orderData.deliveryType === 'CDEK_PICKUP' &&
        orderData.address.pickupPointCode
      ) {
        requestBody.delivery_point = orderData.address.pickupPointCode;
      } else {
        requestBody.to_location = toLocation;
      }

      this.logger.log(
        `Creating CDEK order: ${JSON.stringify(requestBody, null, 2)}`,
      );

      const response = await this.cdekRequest<any>('POST', '/orders', requestBody);

      const createErrors = response.requests?.flatMap(r => r.errors || []) || [];
      if (createErrors.length || response.requests?.some(r => r.type === 'CREATE' && r.state === 'INVALID')) {
        throw new Error(createErrors.map(e => e.message || e.code).join('; ') || 'СДЭК отклонил создание накладной');
      }

      this.logger.log(`CDEK order response: ${JSON.stringify(response)}`);

      // CDEK возвращает entity.uuid
      const uuid = response.entity?.uuid;

      if (!uuid) {
        throw new Error('CDEK не вернул UUID заказа');
      }

      // Номер заказа CDEK придёт через webhook позже
      return { uuid, cdekNumber: null };
    } catch (error) {
      this.logger.error('Ошибка создания заказа в CDEK:', error);
      if (error.response?.data) {
        this.logger.error(
          'CDEK API ответ:',
          JSON.stringify(error.response.data),
        );
      }
      throw new Error('Не удалось создать заказ в CDEK');
    }
  }

  /**
   * CDEK-статусы, на которых посылка УЖЕ уехала со склада отправителя —
   * после них накладную менять/удалять нельзя (CDEK откажет), редактирование запрещаем.
   */
  private readonly cdekShippedCodes = new Set([
    'TAKEN_BY_TRANSPORTER_FROM_SENDER_CITY',
    'SENT_TO_TRANSIT_CITY',
    'ACCEPTED_IN_TRANSIT_CITY',
    'TAKEN_BY_TRANSPORTER_FROM_TRANSIT_CITY',
    'SENT_TO_RECIPIENT_CITY',
    'ACCEPTED_AT_RECIPIENT_CITY_WAREHOUSE',
    'ACCEPTED_AT_PICK_UP_POINT',
    'READY_TO_BE_HANDED_OVER',
    'TAKEN_BY_COURIER',
    'RECEIVED',
    'DELIVERED',
    'NOT_DELIVERED',
    'RETURNED',
    'RETURNED_TO_SENDER',
  ]);

  /** Уехала ли посылка со склада отправителя (по коду CDEK-статуса). */
  isCdekShipped(cdekStatusCode: string | null | undefined): boolean {
    return !!cdekStatusCode && this.cdekShippedCodes.has(cdekStatusCode);
  }

  /**
   * Удалить заказ (накладную) в CDEK по uuid. Возможно только пока посылка не уехала.
   * DELETE /v2/orders/{uuid}.
   */
  async deleteCdekOrder(uuid: string): Promise<void> {
    try {
      const current = await this.cdekRequest<any>('GET', `/orders/${uuid}`);
      const status = latestCdekStatus(current.entity?.statuses);
      if (status?.code === 'REMOVED') return;
      if (!canRecreateCdekWaybill(status?.code)) {
        throw new Error(cdekDispatchReason(status) || 'СДЭК не подтвердил возможность удалить накладную');
      }
      const deleted = await this.cdekRequest<any>('DELETE', `/orders/${uuid}`);
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = attempt === 0 ? deleted : await this.cdekRequest<any>('GET', `/orders/${uuid}`).catch(error => {
          const errors = error.response?.data?.requests?.flatMap(r => r.errors || []) || [];
          if (errors.some(e => /entity_not_found|order_not_found/i.test(e.code))) return { removed: true };
          throw error;
        });
        if (response.removed || latestCdekStatus(response.entity?.statuses)?.code === 'REMOVED' ||
          response.requests?.some(r => r.type === 'DELETE' && r.state === 'SUCCESSFUL')) break;
        const errors = response.requests?.flatMap(r => r.errors || []) || [];
        if (errors.length) throw new Error(errors.map(e => e.message || e.code).join('; '));
        if (attempt === 19) throw new Error('СДЭК ещё не подтвердил удаление накладной. Повторите позже');
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      this.logger.log(`CDEK заказ удалён: ${uuid}`);
    } catch (error: any) {
      this.logger.warn(`Не удалось удалить заказ CDEK ${uuid}: ${error.message}`);
      throw error;
    }
  }

  /**
   * Обновить заказ в CDEK (PATCH /v2/orders).
   * CDEK разрешает менять данные только пока посылка не уехала со склада отправителя.
   * Если CDEK откажет (посылка уже в пути) — кидаем исключение, вызывающий сам решит что делать.
   */
  async updateCdekOrder(
    uuid: string,
    patch: {
      recipientName?: string;
      recipientPhone?: string;
      recipientEmail?: string;
      // курьерская доставка — адрес
      toLocation?: {
        cityCode?: number;
        address?: string;
      };
      // самовывоз — код ПВЗ
      pickupPointCode?: string;
      comment?: string;
    },
  ): Promise<void> {
    const body: any = { uuid };

    if (
      patch.recipientName ||
      patch.recipientPhone ||
      patch.recipientEmail
    ) {
      body.recipient = {};
      if (patch.recipientName) body.recipient.name = patch.recipientName;
      if (patch.recipientPhone) {
        body.recipient.phones = [{ number: patch.recipientPhone }];
      }
      if (patch.recipientEmail) body.recipient.email = patch.recipientEmail;
    }

    if (patch.toLocation && (patch.toLocation.cityCode || patch.toLocation.address)) {
      body.to_location = {};
      if (patch.toLocation.cityCode) body.to_location.code = patch.toLocation.cityCode;
      if (patch.toLocation.address) body.to_location.address = patch.toLocation.address;
    }

    if (patch.pickupPointCode) {
      body.delivery_point = patch.pickupPointCode;
    }

    if (patch.comment !== undefined) {
      body.comment = patch.comment;
    }

    // Если кроме uuid ничего не передали — нечего обновлять
    if (Object.keys(body).length === 1) {
      this.logger.log(`CDEK update skipped (no editable fields): uuid=${uuid}`);
      return;
    }

    try {
      await this.applyCdekUpdate(uuid, body);
      this.logger.log(`CDEK order updated: ${uuid}`);
    } catch (error: any) {
      const apiResponse = error.response?.data;
      this.logger.error(
        `Не удалось обновить заказ CDEK ${uuid}: ${error.message}` +
          (apiResponse ? ` | ${JSON.stringify(apiResponse)}` : ''),
      );
      throw new Error(
        apiResponse?.requests?.[0]?.errors?.[0]?.message ||
          error.message || 'CDEK update failed',
      );
    }
  }

  private async applyCdekUpdate(uuid: string, body: any, previousRequestIds: string[] = []): Promise<void> {
    let response = await this.cdekRequest<any>('PATCH', '/orders', body);
    const submitted = response.requests?.find(r => r.type === 'UPDATE' && !previousRequestIds.includes(r.request_uuid));
    if (!submitted) throw new Error('СДЭК не подтвердил приём запроса изменения');
    for (let attempt = 0; attempt < 20; attempt++) {
      const request = attempt === 0 ? submitted : response.requests?.find(r =>
        r.type === 'UPDATE' && submitted.request_uuid && r.request_uuid === submitted.request_uuid);
      if (request?.errors?.length || request?.state === 'INVALID') {
        throw new Error(request.errors?.map(e => e.message || e.code).join('; ') || 'СДЭК отклонил изменение');
      }
      if (request?.state === 'SUCCESSFUL') return;
      if (attempt === 19) break;
      await new Promise(resolve => setTimeout(resolve, 500));
      response = await this.cdekRequest<any>('GET', `/orders/${uuid}`);
    }
    throw new Error('СДЭК ещё не подтвердил изменение. Проверьте накладную перед печатью');
  }

  async updateCdekOrderItems(order: {
    orderNumber: string; cdekUuid: string | null; cdekNumber: string | null;
    items: Array<{ name: string; size: string | null; productId: number | null; quantity: number; price: number }>;
  }): Promise<void> {
    if (!order.cdekUuid) throw new Error('У заказа нет накладной СДЭК');
    const remote = await this.cdekRequest<any>('GET', `/orders/${order.cdekUuid}`);
    const entity = remote.entity;
    if (entity?.uuid !== order.cdekUuid || entity.number !== order.orderNumber ||
      (order.cdekNumber && String(entity.cdek_number) !== order.cdekNumber)) {
      throw new Error('СДЭК вернул другую накладную; изменение остановлено');
    }
    if (latestCdekStatus(entity.statuses)?.code !== 'CREATED') throw new Error('Менять состав можно только до передачи посылки в СДЭК');
    if (entity.packages?.length !== 1 || !entity.packages[0].package_id) {
      throw new Error('Не удалось однозначно определить упаковку СДЭК для изменения состава');
    }
    if (remote.requests?.some(r => r.type === 'DELETE' || ['ACCEPTED', 'WAITING'].includes(r.state))) {
      throw new Error('СДЭК ещё выполняет другую операцию с накладной. Повторите сохранение позже');
    }
    const existing = entity.packages[0];
    const items = order.items.map(item => {
      const sku = item.productId != null ? String(item.productId) : item.name;
      const previous = existing.items?.find(i => i.ware_key === sku);
      return {
        ...previous,
        name: item.size ? `${item.name} (${item.size})` : item.name,
        ware_key: sku, amount: item.quantity, cost: item.price,
        payment: { value: 0 }, weight: previous?.weight || 200,
      };
    });
    const previousWeight = (existing.items || []).reduce((sum, i) => sum + (i.weight || 200) * i.amount, 0);
    const itemsWeight = items.reduce((sum, i) => sum + i.weight * i.amount, 0);
    await this.applyCdekUpdate(order.cdekUuid, {
      uuid: order.cdekUuid, type: entity.type || 1, recipient: entity.recipient,
      packages: [{
        package_id: existing.package_id, number: existing.number,
        weight: Math.max(1, existing.weight - previousWeight + itemsWeight),
        length: existing.length, width: existing.width, height: existing.height,
        comment: existing.comment, items,
      }],
    }, (remote.requests || []).map(r => r.request_uuid).filter(Boolean));
  }

  /**
   * Получить информацию о заказе CDEK по UUID
   */
  async getCdekOrderInfo(uuid: string): Promise<{
    uuid: string;
    cdekNumber: string | null;
    status: string;
    statusCode: string;
  }> {
    try {
      const response = await this.cdekRequest<any>('GET', `/orders/${uuid}`);

      return {
        uuid: response.entity?.uuid,
        cdekNumber: response.entity?.cdek_number || null,
        status: response.entity?.statuses?.[0]?.name || 'Неизвестно',
        statusCode: response.entity?.statuses?.[0]?.code || 'UNKNOWN',
      };
    } catch (error) {
      this.logger.error('Ошибка получения информации о заказе CDEK:', error);
      throw new Error('Не удалось получить информацию о заказе CDEK');
    }
  }

  /**
   * Получить URL для отслеживания заказа CDEK
   */
  getCdekTrackingUrl(cdekNumber: string): string {
    return `https://www.cdek.ru/ru/tracking?order_id=${cdekNumber}`;
  }

  /**
   * Сформировать и скачать квитанцию (накладную) CDEK в PDF по uuid заказа.
   * Двухшаговый процесс: POST /print/orders создаёт печатную форму (готовится не сразу),
   * затем GET /print/orders/{uuid}.pdf отдаёт PDF. Пуллим готовность с паузами.
   */
  async getCdekWaybillPdf(orderUuid: string): Promise<Buffer> {
    const token = await this.getCdekToken();
    const apiUrl = this.getCdekApiUrl();

    // 1. Создаём печатную форму
    const created = await this.cdekRequest<any>('POST', '/print/orders', {
      orders: [{ order_uuid: orderUuid }],
      copy_count: 1,
    });
    const formUuid = created?.entity?.uuid;
    if (!formUuid) {
      throw new Error('CDEK не вернул uuid печатной формы');
    }

    // 2. Пуллим PDF — форма готовится несколько секунд
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const response = await firstValueFrom(
          this.httpService.request({
            method: 'GET',
            url: `${apiUrl}/print/orders/${formUuid}.pdf`,
            responseType: 'arraybuffer',
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        const buf = Buffer.from(response.data);
        // Готовый PDF начинается с "%PDF"; иначе CDEK вернул JSON «ещё не готово»
        if (buf.slice(0, 4).toString() === '%PDF') {
          return buf;
        }
      } catch {
        // 4xx пока форма не готова — продолжаем ждать
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    throw new Error('Квитанция CDEK не готова — попробуйте позже');
  }

  /**
   * Маппинг статусов CDEK на наши статусы заказа
   */
  private readonly cdekStatusMap: Record<string, string> = {
    // Заказ создан/принят
    CREATED: 'CONFIRMED',
    ACCEPTED: 'CONFIRMED',
    // Заказ в обработке/на складе
    RECEIVED_AT_SHIPMENT_WAREHOUSE: 'PROCESSING',
    READY_FOR_SHIPMENT_IN_SENDER_CITY: 'PROCESSING',
    TAKEN_BY_TRANSPORTER_FROM_SENDER_CITY: 'SHIPPED',
    // В пути
    SENT_TO_TRANSIT_CITY: 'SHIPPED',
    ACCEPTED_IN_TRANSIT_CITY: 'SHIPPED',
    TAKEN_BY_TRANSPORTER_FROM_TRANSIT_CITY: 'SHIPPED',
    SENT_TO_RECIPIENT_CITY: 'SHIPPED',
    // Прибыл в город/ПВЗ
    ACCEPTED_AT_RECIPIENT_CITY_WAREHOUSE: 'SHIPPED',
    ACCEPTED_AT_PICK_UP_POINT: 'SHIPPED',
    READY_TO_BE_HANDED_OVER: 'SHIPPED',
    // Доставляется курьером
    TAKEN_BY_COURIER: 'SHIPPED',
    // ВРУЧЕН
    RECEIVED: 'DELIVERED',
    DELIVERED: 'DELIVERED',
    // Возврат
    NOT_DELIVERED: 'CANCELLED',
    RETURNED: 'REFUNDED',
    RETURNED_TO_SENDER: 'REFUNDED',
  };

  /**
   * Названия статусов CDEK на русском
   */
  private readonly cdekStatusNames: Record<string, string> = {
    CREATED: 'Создан',
    ACCEPTED: 'Принят',
    RECEIVED_AT_SHIPMENT_WAREHOUSE: 'Принят на склад отправки',
    READY_FOR_SHIPMENT_IN_SENDER_CITY: 'Готов к отправке',
    TAKEN_BY_TRANSPORTER_FROM_SENDER_CITY: 'Забран перевозчиком',
    SENT_TO_TRANSIT_CITY: 'Отправлен в транзитный город',
    ACCEPTED_IN_TRANSIT_CITY: 'Принят в транзитном городе',
    TAKEN_BY_TRANSPORTER_FROM_TRANSIT_CITY: 'Забран из транзитного города',
    SENT_TO_RECIPIENT_CITY: 'Отправлен в город получателя',
    ACCEPTED_AT_RECIPIENT_CITY_WAREHOUSE: 'Принят на склад в городе получателя',
    ACCEPTED_AT_PICK_UP_POINT: 'Прибыл в пункт выдачи',
    READY_TO_BE_HANDED_OVER: 'Готов к выдаче',
    TAKEN_BY_COURIER: 'Передан курьеру',
    RECEIVED: 'Вручён',
    DELIVERED: 'Доставлен',
    NOT_DELIVERED: 'Не доставлен',
    RETURNED: 'Возвращён',
    RETURNED_TO_SENDER: 'Возвращён отправителю',
  };

  /**
   * Обработка webhook от CDEK — обновляет статус заказа в БД.
   * CDEK шлёт JSON вида:
   *   { type: 'ORDER_STATUS', uuid: '...', attributes: { code: 'RECEIVED', cdek_number: '...', date_time: '...' } }
   */
  async handleCdekWebhook(payload: any): Promise<{
    orderNumber?: string;
    orderId?: string;
    newStatus?: string;
    cdekStatus?: string;
    cdekStatusName?: string;
  }> {
    if (payload?.type !== 'ORDER_STATUS') {
      this.logger.log(`Ignoring CDEK webhook type: ${payload?.type}`);
      return {};
    }

    const uuid: string | undefined = payload.uuid;
    const cdekNumber: string | undefined = payload.attributes?.cdek_number;
    const cdekStatusCode: string | undefined = payload.attributes?.code;
    const cdekStatusName =
      (cdekStatusCode && this.cdekStatusNames[cdekStatusCode]) ||
      payload.attributes?.name ||
      cdekStatusCode;
    const statusDate = payload.attributes?.date_time
      ? new Date(payload.attributes.date_time)
      : new Date();

    if (!uuid && !cdekNumber) {
      this.logger.warn('CDEK webhook missing uuid and cdek_number');
      return {};
    }

    const order = await this.prisma.order.findFirst({
      where: {
        OR: [
          ...(uuid ? [{ cdekUuid: uuid }] : []),
          ...(cdekNumber ? [{ cdekNumber: cdekNumber }] : []),
        ],
      },
    });

    if (!order) {
      // Нормально: CDEK шлёт статусы и по чужим/тестовым заказам в рамках договора.
      // Не наш заказ — просто игнорируем (не ошибка).
      this.logger.log(
        `CDEK webhook: заказ не наш, игнор (uuid=${uuid}, cdekNumber=${cdekNumber})`,
      );
      return {
        cdekStatus: cdekStatusCode,
        cdekStatusName,
        newStatus: cdekStatusCode ? this.cdekStatusMap[cdekStatusCode] : undefined,
      };
    }

    const mappedStatus = cdekStatusCode ? this.cdekStatusMap[cdekStatusCode] : undefined;
    const shouldUpdateOrderStatus =
      mappedStatus &&
      order.status !== OrderStatus.CANCELLED &&
      order.status !== OrderStatus.REFUNDED &&
      this.isStatusTransitionAllowed(order.status, mappedStatus as OrderStatus);

    const updated = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        ...(cdekNumber && !order.cdekNumber ? { cdekNumber } : {}),
        ...(uuid && !order.cdekUuid ? { cdekUuid: uuid } : {}),
        cdekStatus: cdekStatusCode,
        cdekStatusName,
        cdekStatusDate: statusDate,
        ...(shouldUpdateOrderStatus
          ? { status: mappedStatus as OrderStatus }
          : {}),
      },
    });

    this.logger.log(
      `CDEK webhook: обновлён заказ ${updated.orderNumber}, cdekStatus=${cdekStatusCode}` +
        (shouldUpdateOrderStatus ? `, status=${mappedStatus}` : ''),
    );

    return {
      orderNumber: updated.orderNumber,
      orderId: updated.id,
      newStatus: mappedStatus,
      cdekStatus: cdekStatusCode,
      cdekStatusName,
    };
  }

  /**
   * Запросить актуальный статус заказа напрямую в CDEK API и записать в БД.
   * Полезно если webhook потерялся.
   */
  async refreshCdekStatusForOrder(orderNumber: string) {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
    });
    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }
    if (!order.cdekUuid && !order.cdekNumber) {
      throw new NotFoundException(
        `У заказа ${orderNumber} нет CDEK-идентификаторов`,
      );
    }

    // Предпочитаем uuid — работает стабильнее на всех средах
    const identifier = order.cdekUuid ?? order.cdekNumber!;
    const cdekOrder = await this.cdekRequest<any>(
      'GET',
      `/orders/${identifier}`,
    );

    // CDEK возвращает историю в `entity.statuses` от новых к старым, но порядок
    // не документирован — берём статус с самой поздней датой, а не по позиции.
    const latest = latestCdekStatus(cdekOrder?.entity?.statuses);
    const cdekStatusCode: string | undefined = latest?.code;
    const cdekStatusName =
      (cdekStatusCode && this.cdekStatusNames[cdekStatusCode]) ||
      latest?.name ||
      cdekStatusCode;
    const statusDate = latest?.date_time
      ? new Date(latest.date_time)
      : new Date();

    const mappedStatus = cdekStatusCode ? this.cdekStatusMap[cdekStatusCode] : undefined;
    const shouldUpdateOrderStatus =
      mappedStatus &&
      order.status !== OrderStatus.CANCELLED &&
      order.status !== OrderStatus.REFUNDED &&
      this.isStatusTransitionAllowed(order.status, mappedStatus as OrderStatus);

    const cdekNumber = cdekOrder?.entity?.cdek_number;

    const updated = await this.prisma.order.update({
      where: { orderNumber },
      data: {
        ...(cdekNumber && !order.cdekNumber ? { cdekNumber } : {}),
        ...(cdekStatusCode ? { cdekStatus: cdekStatusCode } : {}),
        ...(cdekStatusName ? { cdekStatusName } : {}),
        ...(cdekStatusCode ? { cdekStatusDate: statusDate } : {}),
        ...(shouldUpdateOrderStatus
          ? { status: mappedStatus as OrderStatus }
          : {}),
      },
    });

    this.logger.log(
      `CDEK pull-refresh: ${orderNumber} → ${cdekStatusCode} (${cdekStatusName})`,
    );

    return {
      orderNumber: updated.orderNumber,
      cdekStatus: updated.cdekStatus,
      cdekStatusName: updated.cdekStatusName,
      cdekStatusDate: updated.cdekStatusDate,
      status: updated.status,
      trackingUrl: updated.cdekNumber
        ? this.getCdekTrackingUrl(updated.cdekNumber)
        : null,
    };
  }

  /**
   * Авто-добор трек-номера CDEK. Раз в 10 минут обновляем CDEK-заказы, у которых
   * накладная создана (есть cdekUuid), но номер ещё не присвоен (cdekNumber пуст)
   * и заказ ещё в пути. Подстраховка к webhook — если он не дошёл. Берём не больше 30
   * за раз, не трогаем доставленные/отменённые.
   */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'cdek-track-number-poll' })
  async pollCdekTrackNumbers(): Promise<void> {
    const orders = await this.prisma.order.findMany({
      where: {
        deliveryType: 'CDEK_PICKUP',
        cdekUuid: { not: null },
        cdekNumber: null,
        status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.DELIVERED] },
      },
      select: { orderNumber: true },
      take: 30,
    });

    for (const o of orders) {
      try {
        await this.refreshCdekStatusForOrder(o.orderNumber);
      } catch (error: any) {
        this.logger.error(
          `CDEK track-poll: ошибка для ${o.orderNumber}: ${error.message}`,
        );
      }
    }
  }

  /**
   * Не даём CDEK-статусу «откатить» заказ назад.
   * Например: статус заказа уже DELIVERED — CDEK не должен вернуть SHIPPED.
   */
  private isStatusTransitionAllowed(
    current: OrderStatus,
    next: OrderStatus,
  ): boolean {
    const weight: Record<OrderStatus, number> = {
      PENDING: 0,
      PAYMENT_FAILED: 0,
      CONFIRMED: 1,
      AWAITING_PREORDER: 99,
      PROCESSING: 2,
      SHIPPED: 3,
      DELIVERED: 4,
      CANCELLED: 99,
      REFUNDED: 99,
    };
    // Меняем только если это ДВИЖЕНИЕ ВПЕРЁД по пайплайну доставки
    return weight[next] > weight[current];
  }
}
