import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../../common/email/email.service';
import { DeliveryService } from '../../delivery/delivery.service';
import { OrdersService } from '../../orders/orders.service';
import { pickMainImage } from '../../common/utils/product-image.util';
import { paymentMethodLabel } from '../../common/utils/payment-label';
import { normalizePhoneE164, requirePhoneE164 } from '../../common/utils/phone.util';
import { createOrdersXlsx, formatExportMoscowDate, exportOrderStatus } from './orders-export.util';
import {
  changeReservedQuantity,
  lockProducts,
  purchaseAvailability,
} from '../../common/utils/preorder.util';

interface FindAllParams {
  status?: OrderStatus;
  isPaid?: boolean;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  limit?: number;
}

@Injectable()
export class AdminOrdersService {
  private readonly logger = new Logger(AdminOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly deliveryService: DeliveryService,
    @Inject(forwardRef(() => OrdersService))
    private readonly ordersService: OrdersService,
  ) {}

  /**
   * Попросить CDEK отдать актуальный статус по заказу и записать в БД.
   * Прокси к DeliveryService.refreshCdekStatusForOrder, чтобы вызывать из админ-контроллера.
   */
  async refreshCdekStatus(orderNumber: string) {
    return this.deliveryService.refreshCdekStatusForOrder(orderNumber);
  }

  async syncCdekItems(orderNumber: string) {
    const order = await this.prisma.order.findUnique({ where: { orderNumber }, include: { items: true } });
    if (!order) throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    if (!order.isPaid || order.inventoryReleased || !['CONFIRMED', 'PROCESSING'].includes(order.status)) {
      throw new BadRequestException('Изменение накладной доступно только для оплаченного действующего заказа');
    }
    try {
      await this.deliveryService.updateCdekOrderItems(order);
      const check = await this.deliveryService.verifyDispatch(order, true);
      if (!check.allowed) throw new Error(check.reason);
      return { ...order, cdekDispatch: check };
    } catch (error: any) {
      throw new BadRequestException(error.message || 'Не удалось обновить состав в СДЭК');
    }
  }

  async refreshPayment(orderNumber: string) {
    return this.ordersService.refreshOrderPayment(orderNumber);
  }

  async resendReceipt(orderNumber: string) {
    return this.ordersService.resendPaidOrderReceipt(orderNumber);
  }

  /**
   * Создать накладную CDEK для существующего заказа (ручной/разовый вызов из админки).
   * Для заказов, оплаченных до автосоздания, или если накладная не создалась.
   */
  async createCdekInvoice(orderNumber: string) {
    const order = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE order_number = ${orderNumber} FOR UPDATE`;
      const current = await tx.order.findUnique({
        where: { orderNumber },
        include: { items: true },
      });
      if (!current) {
        throw new NotFoundException(`Заказ ${orderNumber} не найден`);
      }
      if (
        !current.isPaid ||
        [
          OrderStatus.CANCELLED,
          OrderStatus.REFUNDED,
          OrderStatus.PAYMENT_FAILED,
        ].includes(current.status as any)
      ) {
        throw new BadRequestException(
          'Заказ должен быть оплачен и не должен быть отменён или возвращён',
        );
      }
      if (current.deliveryType !== 'CDEK_PICKUP') {
        throw new BadRequestException('У заказа не CDEK-доставка');
      }
      if (current.cdekUuid) {
        throw new BadRequestException('Накладная CDEK уже создана');
      }
      if (!current.cdekCityCode) {
        throw new BadRequestException('У заказа нет кода города CDEK');
      }

      if (current.inventoryReleased) {
        if (
          ![OrderStatus.CONFIRMED, OrderStatus.PROCESSING].includes(
            current.status as any,
          ) ||
          this.deliveryService.isCdekShipped(current.cdekStatus)
        ) {
          throw new BadRequestException(
            'Нельзя восстановить резерв для заказа в этом статусе',
          );
        }
        // The order lock prevents two retries from reserving the same items twice.
        // Keep this transaction separate from CDEK: if CDEK fails, the paid order
        // retains its reservation and the next attempt only retries the invoice.
        await lockProducts(
          tx,
          current.items.flatMap((item) =>
            item.productId == null ? [] : [item.productId],
          ),
        );
        for (const item of current.items) {
          if (item.productId == null) {
            throw new BadRequestException(
              `Товар «${item.name}» удалён — резерв восстановить нельзя`,
            );
          }
          await changeReservedQuantity(tx, {
            ...item,
            productId: item.productId,
            size: item.size ?? '',
          });
        }
        await tx.order.update({
          where: { orderNumber },
          data: {
            inventoryReleased: false,
            status: OrderStatus.CONFIRMED,
            cancelReason: null,
          },
        });
      }
      return { ...current, cdekCityCode: current.cdekCityCode };
    });

    const result = await this.deliveryService.createCdekOrder({
      orderNumber: order.orderNumber,
      deliveryType: 'CDEK_PICKUP',
      recipient: {
        firstName: order.firstName,
        lastName: order.lastName,
        phone: order.phone,
        email: order.email,
      },
      address: {
        cityCode: order.cdekCityCode,
        postalCode: order.postalCode ?? undefined,
        pickupPointCode: order.pickupPoint ?? undefined,
      },
      items: order.items.map((item) => ({
        // Размер в названии — чтобы отправитель видел в накладной CDEK, что класть.
        name: item.size ? `${item.name} (${item.size})` : item.name,
        sku: item.productId != null ? String(item.productId) : item.name,
        quantity: item.quantity,
        price: item.price,
        weight: 200,
      })),
    });

    const updated = await this.prisma.order.update({
      where: { orderNumber },
      data: {
        cdekUuid: result.uuid,
        ...(result.cdekNumber ? { cdekNumber: result.cdekNumber } : {}),
      },
    });
    this.logger.log(
      `Накладная CDEK создана вручную для ${orderNumber}: uuid=${result.uuid}`,
    );
    return updated;
  }

  /**
   * Пересоздать накладную CDEK для заказа: удалить старую в CDEK и создать новую
   * (с актуальным составом/размерами). Только если посылка ещё не уехала.
   */
  async recreateCdekInvoice(orderNumber: string) {
    const order = await this.prisma.order.findUnique({ where: { orderNumber } });
    if (!order) throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    if (!order.isPaid || order.inventoryReleased || ![OrderStatus.CONFIRMED, OrderStatus.PROCESSING].includes(order.status as any)) {
      throw new BadRequestException('Пересоздание доступно только для оплаченного действующего заказа с резервом');
    }
    if (order.deliveryType !== 'CDEK_PICKUP') {
      throw new BadRequestException('У заказа не CDEK-доставка');
    }
    if (this.deliveryService.isCdekShipped(order.cdekStatus)) {
      throw new BadRequestException(
        `Посылка уже отправлена (${order.cdekStatusName || order.cdekStatus}) — накладную пересоздать нельзя`,
      );
    }

    // Удаляем старую накладную в CDEK (если была) и обнуляем CDEK-поля
    if (order.cdekUuid) {
      await this.deliveryService.deleteCdekOrder(order.cdekUuid);
      await this.prisma.order.update({
        where: { orderNumber },
        data: {
          cdekUuid: null, cdekNumber: null, cdekStatus: null,
          cdekStatusName: null, cdekStatusDate: null,
        },
      });
    }
    // Создаём новую (подхватит размер в названии из актуального кода)
    return this.createCdekInvoice(orderNumber);
  }

  /**
   * Массово пересоздать накладные для всех CDEK-заказов с накладной, которые ещё
   * НЕ уехали со склада. Удаляет старые в CDEK и создаёт новые (с размером в
   * названии). У уехавших накладную не трогаем. Возвращает сводку.
   */
  async recreateAllCdekInvoices() {
    const orders = await this.prisma.order.findMany({
      where: { deliveryType: 'CDEK_PICKUP', cdekUuid: { not: null } },
      select: { orderNumber: true, cdekStatus: true },
    });

    const result = { total: 0, recreated: 0, skipped: 0, failed: [] as string[] };
    for (const o of orders) {
      if (this.deliveryService.isCdekShipped(o.cdekStatus)) {
        result.skipped++; // уже уехала — не трогаем
        continue;
      }
      result.total++;
      try {
        await this.recreateCdekInvoice(o.orderNumber);
        result.recreated++;
      } catch (error: any) {
        result.failed.push(`${o.orderNumber}: ${error.message}`);
      }
      // Пауза между заказами — не долбить CDEK пачкой (защита от анти-бот WAF).
      await new Promise((r) => setTimeout(r, 1500));
    }
    this.logger.log(
      `Массовое пересоздание накладных CDEK: ${result.recreated}/${result.total} (пропущено уехавших ${result.skipped})`,
    );
    return result;
  }

  /**
   * Создать накладные CDEK для всех оплаченных CDEK-заказов без накладной.
   * Разовая массовая операция (для заказов, оплаченных до автосоздания, или
   * если webhook/создание пропустилось). Возвращает сводку.
   */
  async createMissingCdekInvoices() {
    const orders = await this.prisma.order.findMany({
      where: {
        isPaid: true,
        inventoryReleased: false,
        status: {
          notIn: [
            OrderStatus.CANCELLED,
            OrderStatus.REFUNDED,
            OrderStatus.PAYMENT_FAILED,
          ],
        },
        deliveryType: 'CDEK_PICKUP',
        cdekUuid: null,
        cdekCityCode: { not: null },
      },
      select: { orderNumber: true },
    });

    const result = { total: orders.length, created: 0, failed: [] as string[] };
    for (const o of orders) {
      try {
        await this.createCdekInvoice(o.orderNumber);
        result.created++;
      } catch (error: any) {
        result.failed.push(`${o.orderNumber}: ${error.message}`);
      }
    }
    this.logger.log(
      `Массовое создание накладных CDEK: создано ${result.created}/${result.total}`,
    );
    return result;
  }

  /**
   * Получить PDF-квитанцию (накладную) CDEK по заказу.
   */
  async getWaybillPdf(orderNumber: string): Promise<Buffer> {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      select: { cdekUuid: true },
    });
    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }
    if (!order.cdekUuid) {
      throw new BadRequestException(
        'Накладная CDEK ещё не создана для этого заказа',
      );
    }
    const pdf = await this.deliveryService.getCdekWaybillPdf(order.cdekUuid);
    const current = await this.prisma.order.findUnique({
      where: { orderNumber },
      select: { cdekUuid: true },
    });
    if (current?.cdekUuid !== order.cdekUuid) {
      throw new BadRequestException('Накладная изменилась во время подготовки PDF. Повторите скачивание');
    }
    return pdf;
  }

  /**
   * Получить список всех заказов с фильтрами
   */
  async findAll(params: FindAllParams) {
    const {
      status,
      isPaid,
      search,
      dateFrom,
      dateTo,
      page = 1,
      limit = 20,
    } = params;

    const where: Prisma.OrderWhereInput = {};

    if (status) where.status = status;
    if (isPaid !== undefined) where.isPaid = isPaid;

    if (search) {
      where.OR = [
        { orderNumber: { contains: search, mode: 'insensitive' } },
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (dateFrom || dateTo) {
      where.createdAt = {};
      if (dateFrom) where.createdAt.gte = new Date(dateFrom);
      if (dateTo) where.createdAt.lte = new Date(dateTo);
    }

    const skip = (page - 1) * limit;

    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: {
          items: {
            include: {
              product: { select: { slug: true, images: true } },
            },
          },
          promoCodeUsages: {
            include: {
              promoCode: { select: { code: true, type: true, value: true } },
            },
          },
          user: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              avatarUrl: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      orders: orders.map((order) => this.formatOrder(order)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Получить заказ по номеру (полная инфа)
   */
  async findByNumber(orderNumber: string) {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: {
        items: {
          include: {
            product: { select: { slug: true, images: true } },
          },
        },
        promoCodeUsages: {
          include: {
            promoCode: { select: { code: true, type: true, value: true } },
          },
        },
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    let cdekDispatch = await this.deliveryService.verifyDispatch(order);
    if (cdekDispatch.carrierStatus === undefined && cdekDispatch.checkedAt !== null) {
      // The detail page needs a carrier status even before the background check runs.
      cdekDispatch = await this.deliveryService.verifyDispatch(order, true);
    }
    return { ...this.formatOrder(order), cdekDispatch };
  }

  /**
   * Изменить статус заказа
   */
  async updateStatus(orderNumber: string, status: OrderStatus) {
    if (status === OrderStatus.CANCELLED) return this.cancelOrder(orderNumber);
    if (status === OrderStatus.REFUNDED)
      // Смена статуса в списке только отмечает возврат и не трогает деньги:
      // настоящий возврат через банк — отдельной кнопкой (POST /refund).
      return this.refundOrder(orderNumber, {
        reason: 'Статус «Возврат» выставлен администратором',
        manual: true,
      });
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Нельзя изменить статус отменённого заказа',
      );
    }

    const updated = await this.prisma.order.update({
      where: { orderNumber },
      data: { status },
    });

    this.logger.log(`Статус заказа ${orderNumber} изменён на ${status}`);

    return updated;
  }

  /**
   * Отменить заказ + вернуть остатки на склад
   */
  async cancelOrder(orderNumber: string, reason?: string) {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException('Заказ уже отменён');
    }

    if (order.status === OrderStatus.DELIVERED) {
      throw new BadRequestException('Нельзя отменить доставленный заказ');
    }

    const cancelled = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE order_number = ${orderNumber} FOR UPDATE`;
      const current = await tx.order.findUnique({
        where: { orderNumber },
        include: { items: true },
      });
      if (
        !current ||
        current.inventoryReleased ||
        [
          OrderStatus.CANCELLED,
          OrderStatus.PAYMENT_FAILED,
          OrderStatus.REFUNDED,
        ].includes(current.status as any)
      ) {
        throw new BadRequestException('Резерв заказа уже освобождён');
      }
      if (
        current.status === OrderStatus.DELIVERED ||
        current.status === OrderStatus.SHIPPED ||
        this.deliveryService.isCdekShipped(current.cdekStatus)
      ) {
        throw new BadRequestException(
          'Нельзя отменить отправленный или доставленный заказ',
        );
      }
      await lockProducts(
        tx,
        current.items.flatMap((item) =>
          item.productId == null ? [] : [item.productId],
        ),
      );
      for (const item of current.items) {
        if (item.productId == null) continue;
        await changeReservedQuantity(
          tx,
          { ...item, productId: item.productId, size: item.size ?? '' },
          true,
        );
      }

      return tx.order.update({
        where: { orderNumber },
        data: {
          status: OrderStatus.CANCELLED,
          inventoryReleased: true,
          cancelReason: reason
            ? `Отменён администратором: ${reason}`
            : 'Отменён администратором',
        },
      });
    });

    this.logger.log(
      `Заказ ${orderNumber} отменён${reason ? `, причина: ${reason}` : ''}`,
    );

    // Удаляем накладную в CDEK, чтобы посылка не поехала по отменённому заказу.
    // Только если накладная есть и ещё не уехала со склада отправителя.
    if (order.cdekUuid && !this.deliveryService.isCdekShipped(order.cdekStatus)) {
      try {
        await this.deliveryService.deleteCdekOrder(order.cdekUuid);
        await this.prisma.order.update({
          where: { orderNumber },
          data: {
            cdekUuid: null, cdekNumber: null, cdekStatus: null,
            cdekStatusName: null, cdekStatusDate: null,
          },
        });
        this.logger.log(`Накладная CDEK удалена при отмене заказа ${orderNumber}`);
      } catch (error: any) {
        this.logger.warn(
          `Не удалось удалить накладную CDEK при отмене ${orderNumber}: ${error.message} — удалить вручную в кабинете CDEK`,
        );
      }
    }

    if (order.isPaid && order.items.some((item) => item.isPreorder)) {
      await this.emailService.sendRaw(order.email, 'Предзаказ отменён',
        '<p>Ваш предзаказ отменён. По вопросу возврата внесённой оплаты свяжитесь с магазином.</p>');
    }
    return cancelled;
  }

  /**
   * Обновить произвольные поля заказа.
   * Если у заказа уже есть cdekUuid — параллельно пушим изменившиеся поля в CDEK.
   * При ошибке CDEK API (например, посылка уже в пути) — DB-обновление не откатываем,
   * только логируем. В ответе вернём флаг cdekSyncError если CDEK не принял.
   */
  async updateOrder(orderNumber: string, data: Prisma.OrderUpdateInput) {
    if (data.phone !== undefined) {
      const phone = typeof data.phone === 'string' ? data.phone : data.phone?.set;
      data = { ...data, phone: requirePhoneE164(phone) };
    }
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
    });
    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    if (data.isPaid !== undefined) {
      await this.updatePayment(orderNumber, { paid: data.isPaid as boolean });
      delete data.isPaid;
    }
    const updated = await this.prisma.order.update({
      where: { orderNumber },
      data,
    });

    this.logger.log(`Заказ ${orderNumber} обновлён (общие поля)`);

    // Пуш изменений в CDEK
    let cdekSyncError: string | null = null;
    if (order.cdekUuid) {
      const patch = this.buildCdekPatch(order, updated, data);
      if (patch) {
        try {
          await this.deliveryService.updateCdekOrder(order.cdekUuid, patch);
        } catch (error: any) {
          cdekSyncError = error?.message || 'CDEK update failed';
          this.logger.warn(
            `Заказ ${orderNumber}: данные в БД обновлены, но CDEK отклонил изменение: ${cdekSyncError}`,
          );
        }
      }
    }

    return cdekSyncError ? { ...updated, cdekSyncError } : updated;
  }

  /**
   * Полностью заменить состав заказа (размер/кол-во/удалить/добавить).
   * В одной транзакции: возвращаем сток по старым позициям, валидируем и списываем
   * по новым (с проверкой наличия), пересоздаём order_items со снэпшотом цен из БД,
   * пересчитываем subtotal/total. Цены берём из БД (не от клиента).
   * Доставку и промокод-скидку не трогаем. Нельзя для отменённых/доставленных.
   */
  async updateOrderItems(
    orderNumber: string,
    newItems: Array<{ productId: number; size: string; quantity: number }>,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });
    if (!order) throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    if (
      order.inventoryReleased ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.REFUNDED ||
      order.status === OrderStatus.DELIVERED
    ) {
      throw new BadRequestException(
        'Нельзя менять состав отменённого/возвращённого/доставленного заказа',
      );
    }
    // Главное ограничение: посылка не должна быть уже забрана перевозчиком.
    // Реальный рубеж — CDEK-статус (после TAKEN_BY_TRANSPORTER... CDEK не даст
    // менять накладную). Если накладной ещё нет — менять можно свободно.
    if (this.deliveryService.isCdekShipped(order.cdekStatus)) {
      throw new BadRequestException(
        `Посылка уже отправлена (статус: ${order.cdekStatusName || order.cdekStatus}) — состав менять нельзя`,
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE order_number = ${orderNumber} FOR UPDATE`;
      const current = await tx.order.findUnique({
        where: { orderNumber },
        include: { items: true },
      });
      if (
        !current ||
        current.status !== order.status ||
        current.isPaid !== order.isPaid
      ) {
        throw new BadRequestException('Заказ изменился. Обновите страницу');
      }
      await lockProducts(tx, [
        ...current.items.flatMap((item) =>
          item.productId == null ? [] : [item.productId],
        ),
        ...newItems.map((item) => item.productId),
      ]);
      for (const old of current.items) {
        if (old.productId == null) continue;
        await changeReservedQuantity(
          tx,
          { ...old, productId: old.productId, size: old.size ?? '' },
          true,
        );
      }
      const itemsData: Array<{
        productId: number;
        name: string;
        sku: string | null;
        color: string | null;
        size: string;
        quantity: number;
        price: number;
        discount: number;
        isPreorder: boolean;
      }> = [];
      let subtotal = 0;

      for (const it of newItems) {
        const product = await tx.product.findFirst({
          where: { id: it.productId, deletedAt: null },
        });
        if (!product) {
          throw new BadRequestException(`Товар ${it.productId} не найден`);
        }
        if (!product.isActive)
          throw new BadRequestException('Товар недоступен для заказа');
        const availability = purchaseAvailability(product, it.size);
        const old = current.items.find(
          (item) => item.productId === it.productId && item.size === it.size,
        );
        const snapshot = old?.isPreorder
          ? {
              isPreorder: true,
            }
          : {
              isPreorder: availability.isPreorder,
            };
        await changeReservedQuantity(tx, { ...it, ...snapshot });

        const finalPrice = Math.floor(
          product.price - (product.price * product.discount) / 100,
        );
        subtotal += finalPrice * it.quantity;
        itemsData.push({
          ...snapshot,
          productId: product.id,
          name: product.name,
          sku: String(product.id),
          color: product.color,
          size: it.size,
          quantity: it.quantity,
          price: product.price,
          discount: product.discount,
        });
      }

      // 3. Пересоздаём позиции заказа
      await tx.orderItem.deleteMany({ where: { orderId: order.id } });
      await tx.orderItem.createMany({
        data: itemsData.map((i) => ({ ...i, orderId: order.id })),
      });

      // 4. Пересчёт сумм (скидку промокода и доставку не трогаем)
      const total = subtotal - current.discountAmount + current.deliveryTotal;
      return tx.order.update({
        where: { id: order.id },
        data: {
          subtotal,
          total,
          ...(order.isPaid
            ? {
                status: OrderStatus.CONFIRMED,
              }
            : {}),
        },
        include: { items: true },
      });
    });

    this.logger.log(
      `Состав заказа ${orderNumber} изменён: позиций ${updated.items.length}, total ${updated.total}`,
    );

    // Keep the existing invoice and track. A mismatch blocks printing until
    // CDEK confirms the new composition; retries only repeat UPDATE.
    if (order.cdekUuid) {
      try {
        await this.deliveryService.updateCdekOrderItems(updated);
        const check = await this.deliveryService.verifyDispatch(updated, true);
        if (!check.allowed) throw new Error(check.reason);
        this.logger.log(`Состав накладной CDEK обновлён для ${orderNumber}; трек сохранён`);
      } catch (error: any) {
        this.logger.warn(`Состав ${orderNumber} сохранён, синхронизация СДЭК не подтверждена: ${error.message}`);
        return { ...updated, cdekSyncError: `Состав заказа сохранён, но изменение накладной СДЭК не подтверждено: ${error.message}. Трек сохранён. Проверьте накладную перед печатью` };
      }
    }

    return this.prisma.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });
  }

  /**
   * Сменить способ оплаты и/или отметить оплату вручную (менеджером).
   * Кейс: клиент не смог оплатить онлайн, заплатил по реквизитам — меняем способ
   * на BANK_TRANSFER и ставим «оплачено». Можно и просто сменить способ, оставив
   * заказ неоплаченным (ждём оплату — подтвердится сама по webhook/polling).
   * Пометка «оплачено» идёт через updatePaymentStatus — со всеми побочками
   * (чек, очистка корзины, создание накладной CDEK), атомарно и идемпотентно.
   */
  async updatePayment(
    orderNumber: string,
    data: { paymentMethod?: PaymentMethod; paid?: boolean },
  ) {
    const order = await this.prisma.order.findUnique({ where: { orderNumber } });
    if (!order) throw new NotFoundException(`Заказ ${orderNumber} не найден`);

    // 1. Смена способа оплаты (если передан)
    if (data.paymentMethod && data.paymentMethod !== order.paymentMethod) {
      await this.prisma.order.update({
        where: { orderNumber },
        data: { paymentMethod: data.paymentMethod },
      });
      this.logger.log(
        `Заказ ${orderNumber}: способ оплаты ${order.paymentMethod} → ${data.paymentMethod}`,
      );
    }

    // 2. Пометка оплаты (если передана)
    if (data.paid === true && !order.isPaid) {
      // Через updatePaymentStatus — чек, корзина, накладная CDEK, идемпотентность.
      await this.ordersService.updatePaymentStatus(orderNumber, 'PAID', 'manual');
      this.logger.log(`Заказ ${orderNumber}: помечен оплаченным вручную`);
    } else if (data.paid === false && order.isPaid) {
      // Снять оплату (откат) — редкий случай, без возврата денег (это вручную).
      await this.prisma.order.update({
        where: { orderNumber },
        data: { isPaid: false, status: OrderStatus.PENDING },
      });
      this.logger.warn(`Заказ ${orderNumber}: оплата снята вручную (откат в PENDING)`);
    }

    return this.prisma.order.findUnique({
      where: { orderNumber },
      include: { items: true },
    });
  }

  /**
   * Создать заказ вручную (менеджером). Проксирует в OrdersService.createManualOrder.
   */
  async createManualOrder(dto: Parameters<OrdersService['createManualOrder']>[0]) {
    return this.ordersService.createManualOrder(dto);
  }

  /**
   * Сравнить старый/новый заказ и собрать diff для CDEK PATCH.
   * Возвращаем null если ни одного поля, релевантного для CDEK, не поменялось.
   */
  private buildCdekPatch(
    before: {
      firstName: string;
      lastName: string;
      phone: string;
      email: string;
      cdekCityCode: number | null;
      street: string | null;
      apartment: string | null;
      pickupPoint: string | null;
      comment: string | null;
      deliveryType: string;
    },
    after: {
      firstName: string;
      lastName: string;
      phone: string;
      email: string;
      cdekCityCode: number | null;
      street: string | null;
      apartment: string | null;
      pickupPoint: string | null;
      comment: string | null;
      deliveryType: string;
    },
    incoming: Prisma.OrderUpdateInput,
  ) {
    const patch: Parameters<DeliveryService['updateCdekOrder']>[1] = {};
    const touched = (key: keyof Prisma.OrderUpdateInput) => incoming[key] !== undefined;

    if (touched('firstName') || touched('lastName')) {
      patch.recipientName = `${after.firstName} ${after.lastName}`.trim();
    }
    if (touched('phone')) {
      patch.recipientPhone = after.phone;
    }
    if (touched('email')) {
      patch.recipientEmail = after.email;
    }
    if (touched('comment')) {
      patch.comment = after.comment ?? '';
    }

    if (after.deliveryType === 'CDEK_PICKUP' && touched('pickupPoint')) {
      if (after.pickupPoint) {
        patch.pickupPointCode = after.pickupPoint;
      }
    } else if (after.deliveryType === 'CDEK_COURIER') {
      const cityChanged = touched('cdekCityCode');
      const addressChanged = touched('street') || touched('apartment');
      if (cityChanged || addressChanged) {
        patch.toLocation = {};
        if (cityChanged && after.cdekCityCode) {
          patch.toLocation.cityCode = after.cdekCityCode;
        }
        if (addressChanged) {
          const parts = [after.street, after.apartment ? `кв. ${after.apartment}` : null]
            .filter(Boolean);
          if (parts.length) patch.toLocation.address = parts.join(', ');
        }
      }
    }

    return Object.keys(patch).length > 0 ? patch : null;
  }

  /**
   * Обновить CDEK-информацию заказа вручную
   */
  async updateCdekInfo(
    orderNumber: string,
    data: {
      cdekNumber?: string;
      cdekUuid?: string;
      cdekStatus?: string;
      cdekStatusName?: string;
    },
  ) {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
    });
    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    const updated = await this.prisma.order.update({
      where: { orderNumber },
      data: {
        ...data,
        ...(data.cdekStatus && { cdekStatusDate: new Date() }),
      },
    });

    this.logger.log(`CDEK-инфо обновлена для ${orderNumber}`);
    return updated;
  }

  /**
   * Оформить возврат
   */
  /**
   * Вернуть деньги покупателю: через Т-Банк или отметить ручной возврат.
   * При полном возврате неотправленного заказа удаляет накладную CDEK.
   */
  async refundOrder(
    orderNumber: string,
    dto: { reason: string; amount?: number; manual?: boolean },
  ) {
    const exists = await this.prisma.order.findUnique({
      where: { orderNumber },
      select: { id: true },
    });
    if (!exists) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    const result = await this.ordersService.refundPaidOrder(orderNumber, dto);
    const order = result.order;

    if (
      result.refund.stockReturned &&
      order.cdekUuid &&
      !this.deliveryService.isCdekShipped(order.cdekStatus)
    ) {
      try {
        await this.deliveryService.deleteCdekOrder(order.cdekUuid);
        result.order = await this.prisma.order.update({
          where: { orderNumber },
          data: {
            cdekUuid: null, cdekNumber: null, cdekStatus: null,
            cdekStatusName: null, cdekStatusDate: null,
          },
        });
        this.logger.log(`Накладная CDEK удалена при возврате ${orderNumber}`);
      } catch (error: any) {
        this.logger.warn(
          `Не удалось удалить накладную CDEK при возврате ${orderNumber}: ${error.message} — удалить вручную в кабинете CDEK`,
        );
      }
    }

    return result;
  }

  /**
   * Отправить произвольное email клиенту по заказу
   */
  async sendCustomEmail(orderNumber: string, subject: string, message: string) {
    const order = await this.prisma.order.findUnique({
      where: { orderNumber },
      select: { email: true, firstName: true, orderNumber: true },
    });
    if (!order) {
      throw new NotFoundException(`Заказ ${orderNumber} не найден`);
    }

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2>Здравствуйте, ${order.firstName}!</h2>
        <p>По вашему заказу <strong>#${order.orderNumber}</strong>:</p>
        <div style="background: #f4f4f4; padding: 15px; border-radius: 5px; white-space: pre-wrap;">${message}</div>
        <p style="margin-top: 20px; color: #666; font-size: 12px;">— Команда Saliy Clothes</p>
      </div>
    `;

    await this.emailService.sendRaw(order.email, subject, html);
    this.logger.log(`Письмо отправлено клиенту заказа ${orderNumber}`);

    return { success: true, sentTo: order.email };
  }

  /**
   * Экспорт заказов в CSV
   */
  private async getExportData(params: FindAllParams, readyOnly: boolean) {
    const { orders } = await this.findAll({ ...params, limit: 10000, page: 1 });

    const header = [
      'Номер заказа',
      'Дата',
      'Время (МСК)',
      'Клиент',
      'Email',
      'Телефон',
      'Статус заказа',
      'Оплачен',
      'Товаров',
      'Сумма',
      'Валюта',
      'Способ оплаты',
      'Доставка',
      'Промокод',
      'К печати СДЭК', 'Актуальный трек СДЭК', 'Комментарий', 'Дата проверки СДЭК', 'Время проверки СДЭК (МСК)',
      'Трек в заказе', 'Состав', 'ПВЗ',
      'Статус СДЭК', 'Дата статуса СДЭК', 'Время статуса СДЭК (МСК)',
      'Исходный телефон для проверки', 'Проверка телефона',
    ];

    const rows: Array<Array<string | number>> = [];
    for (const o of orders as any[]) {
      const check = await this.deliveryService.verifyDispatch(o);
      if (readyOnly && !check.allowed) continue;
      const customer = `${o.firstName} ${o.lastName}`.replace(/;/g, ',');
      const items = o.items?.length || 0;
      const promo = o.promoCode?.code || '';
      const phone = normalizePhoneE164(o.phone);
      rows.push([
        o.orderNumber,
        ...formatExportMoscowDate(o.createdAt),
        customer,
        o.email,
        phone.number || '',
        exportOrderStatus(o.status),
        o.isPaid ? 'да' : 'нет',
        items,
        o.total,
        o.currency,
        paymentMethodLabel(o.paymentMethod, o.paymentMethodDetail),
        o.deliveryType,
        promo,
        check.allowed ? 'ДА' : 'НЕТ', check.allowed ? check.cdekNumber : '', check.reason, ...formatExportMoscowDate(check.checkedAt),
        o.cdekNumber || '', o.items.map(i => `${i.name} (${i.size || ''}) × ${i.quantity}`).join(', '), o.pickupPoint || '',
        o.cdekStatusName || o.cdekStatus || '', ...formatExportMoscowDate(o.cdekStatusDate),
        phone.number ? '' : o.phone || '', phone.reason,
      ]);
    }

    return { header, rows };
  }

  async exportToCsv(params: FindAllParams, readyOnly = false): Promise<string> {
    const { header, rows } = await this.getExportData(params, readyOnly);
    const lines = rows.map(row => row.map(value => `"${String(value ?? '').replace(/"/g, '""')}"`).join(';'));
    return '\uFEFF' + [header.join(';'), ...lines].join('\n');
  }

  async exportToXlsx(params: FindAllParams, readyOnly = false): Promise<Buffer> {
    const { header, rows } = await this.getExportData(params, readyOnly);
    return createOrdersXlsx(header, rows, readyOnly);
  }

  /**
   * Статистика заказов
   */
  async getStats() {
    const [totalOrders, paidOrders, totalRevenue, byStatus, todayOrders] =
      await Promise.all([
        this.prisma.order.count(),
        this.prisma.order.count({ where: { isPaid: true } }),
        this.prisma.order.aggregate({
          where: { isPaid: true, status: { not: OrderStatus.CANCELLED } },
          _sum: { total: true },
        }),
        this.prisma.order.groupBy({
          by: ['status'],
          _count: true,
        }),
        this.prisma.order.count({
          where: {
            createdAt: {
              gte: new Date(new Date().setHours(0, 0, 0, 0)),
            },
          },
        }),
      ]);

    return {
      totalOrders,
      paidOrders,
      todayOrders,
      totalRevenue: totalRevenue._sum.total || 0,
      byStatus: byStatus.reduce(
        (acc, item) => ({ ...acc, [item.status]: item._count }),
        {} as Record<string, number>,
      ),
    };
  }

  /**
   * Форматирование заказа (общий метод)
   */
  private formatOrder(order: any) {
    const formattedItems = order.items.map((item: any) => {
      const imageUrl = pickMainImage(item.product?.images);
      const finalPrice = Math.floor(
        item.price - (item.price * item.discount) / 100,
      );

      return {
        id: item.id,
        productId: item.productId,
        name: item.name,
        slug: item.product?.slug || null,
        color: item.color,
        size: item.size,
        quantity: item.quantity,
        price: item.price,
        discount: item.discount,
        isPreorder: item.isPreorder,
        finalPrice,
        totalPrice: finalPrice * item.quantity,
        imageUrl,
      };
    });

    const originalSubtotal = formattedItems.reduce(
      (sum: number, item: any) => sum + item.price * item.quantity,
      0,
    );

    return {
      ...order,
      // «Яндекс Пэй · Сплит» и т. п. — готовая подпись для админки
      paymentMethodLabel: paymentMethodLabel(
        order.paymentMethod,
        order.paymentMethodDetail,
      ),
      items: formattedItems,
      originalSubtotal,
      promoCode:
        order.promoCodeUsages?.length > 0
          ? order.promoCodeUsages[0].promoCode
          : null,
      cdekTrackingUrl: order.cdekNumber
        ? this.deliveryService.getCdekTrackingUrl(order.cdekNumber)
        : null,
    };
  }
}
