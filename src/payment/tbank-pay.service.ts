import {
  BadGatewayException,
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import axios from 'axios';
import { createHash, timingSafeEqual } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { Agent } from 'https';
import { join } from 'path';
import { rootCertificates } from 'tls';

export type PaymentStatus =
  | 'PENDING'
  | 'PAID'
  | 'FAILED'
  | 'CANCELED'
  | 'REFUNDED';

export interface TbankReceiptItem {
  Name: string;
  Price: number;
  Quantity: number;
  Amount: number;
  Tax: string;
  PaymentMethod?: string;
  PaymentObject?: string;
  [key: string]: unknown;
}

export interface TbankReceipt {
  Email?: string;
  Phone?: string;
  Taxation: string;
  Items: TbankReceiptItem[];
  [key: string]: unknown;
}

export interface TbankRefundOptions {
  full?: boolean;
  orderNumber?: string;
  remainingKop?: number;
  receipt?: TbankReceipt;
  externalRequestId?: string;
}

interface BankResponse {
  Success: boolean;
  ErrorCode: string;
  PaymentId: string;
  OrderId: string;
  Amount: number;
  Status: string;
  PaymentURL?: string;
  Message?: string;
  Details?: string;
  OriginalAmount?: number;
  NewAmount?: number;
}

@Injectable()
export class TbankPayService {
  private readonly terminalKey = process.env.TBANK_TERMINAL_KEY || '';

  private readonly password = process.env.TBANK_PASSWORD || '';

  private readonly baseUrl = (
    process.env.TBANK_BASE_URL || 'https://securepay.tinkoff.ru/v2'
  ).replace(/\/+$/, '');

  private readonly http = axios.create({
    timeout: 15000,
    httpsAgent: new Agent({
      ca: [
        ...rootCertificates,
        ...(existsSync(join(process.cwd(), 'certs/russian_trusted_root_ca.pem'))
          ? [
              readFileSync(
                join(process.cwd(), 'certs/russian_trusted_root_ca.pem'),
                'utf8',
              ),
            ]
          : []),
      ],
    }),
  });

  /**
   * Генерация подписи запроса.
   * Вложенные объекты и массивы не участвуют
   * в формировании Token.
   */
  createToken(payload: Record<string, unknown>): string {
    const values: Record<string, unknown> = {
      ...payload,
      Password: this.password,
    };

    const text = Object.keys(values)
      .filter(
        (key) =>
          key !== 'Token' &&
          values[key] != null &&
          typeof values[key] !== 'object',
      )
      .sort()
      .map((key) => String(values[key]))
      .join('');

    return createHash('sha256').update(text, 'utf8').digest('hex');
  }

  /**
   * Проверка подписи уведомления от банка.
   */
  verifyNotification(payload: Record<string, unknown>): boolean {
    if (
      !this.password ||
      payload.TerminalKey !== this.terminalKey ||
      typeof payload.Token !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(payload.Token)
    ) {
      return false;
    }

    return timingSafeEqual(
      Buffer.from(payload.Token, 'hex'),
      Buffer.from(this.createToken(payload), 'hex'),
    );
  }

  /**
   * Общий метод отправки запросов в Т-Банк.
   */
  private async request(
    method: string,
    payload: Record<string, unknown>,
    exposeBankMessage = false,
    acceptDeclineCode = false,
  ): Promise<BankResponse> {
    if (!this.terminalKey || !this.password) {
      throw new BadGatewayException('Т-Банк не настроен');
    }

    const body = {
      ...payload,
      TerminalKey: this.terminalKey,
    };

    let data: BankResponse;

    try {
      ({ data } = await this.http.post<BankResponse>(
        `${this.baseUrl}/${method}`,
        {
          ...body,
          Token: this.createToken(body),
        },
      ));
    } catch {
      // Не раскрываем Axios errors:
      // они могут содержать подписанные запросы.
      throw new BadGatewayException(
        method === 'Cancel'
          ? 'Не удалось получить ответ Т-Банка. Перед повторным возвратом проверьте состояние платежа.'
          : 'Т-Банк временно недоступен',
      );
    }

    if (
      data?.Success !== true ||
      (!acceptDeclineCode && String(data.ErrorCode) !== '0')
    ) {
      if (String(data?.ErrorCode) === '309' &&
          data?.Details?.includes('request.validate.expected.receipt')) {
        throw new BadGatewayException(
          'Т-Банк требует фискальный чек (309). Проверьте подключение кассы, СНО и НДС.',
        );
      }
      const reason = exposeBankMessage
        ? [data?.ErrorCode, data?.Message, data?.Details]
            .filter(
              (value) =>
                value != null && String(value) !== '' && value !== 'None',
            )
            .join(', ')
        : '';

      throw new BadGatewayException(
        'Т-Банк отклонил запрос' + (reason ? `: ${reason.slice(0, 300)}` : ''),
      );
    }

    return data;
  }

  /**
   * Проверка суммы фискального чека.
   * Все денежные значения передаются в копейках.
   */
  private validateReceipt(receipt: TbankReceipt, expectedAmount: number): void {
    if (!receipt.Email && !receipt.Phone) {
      throw new BadRequestException(
        'Для чека необходимо указать email или телефон',
      );
    }

    if (!receipt.Taxation) {
      throw new BadRequestException('Не указана система налогообложения');
    }

    if (
      !Array.isArray(receipt.Items) ||
      receipt.Items.length === 0 ||
      receipt.Items.length > 100
    ) {
      throw new BadRequestException('Некорректное количество позиций чека');
    }

    let total = 0;

    for (const item of receipt.Items) {
      if (
        !item.Name?.trim() ||
        item.Name.length > 128 ||
        !Number.isSafeInteger(item.Price) ||
        item.Price < 0 ||
        !Number.isFinite(item.Quantity) ||
        item.Quantity <= 0 ||
        !Number.isSafeInteger(item.Amount) ||
        item.Amount < 0 ||
        !item.Tax
      ) {
        throw new BadRequestException('Некорректная позиция фискального чека');
      }

      if (Math.round(item.Price * item.Quantity) !== item.Amount) {
        throw new BadRequestException(
          `Некорректная сумма позиции: ${item.Name}`,
        );
      }

      total += item.Amount;
    }

    if (total !== expectedAmount) {
      throw new BadRequestException(
        `Сумма чека (${total / 100} ₽) не совпадает с суммой операции (${expectedAmount / 100} ₽)`,
      );
    }
  }

  /**
   * Регистрация нового платежа.
   *
   * Receipt является опциональным для совместимости
   * с существующей системой оплаты.
   */
  async registerOrder(params: {
    orderNumber: string;
    amount: number;
    successUrl: string;
    failUrl: string;
    ttlMinutes: number;
    receipt?: TbankReceipt;
  }) {
    const amount = Math.round(params.amount * 100);

    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new BadRequestException('Некорректная сумма платежа');
    }

    const backend = (process.env.BACKEND_URL || '').replace(/\/+$/, '');

    if (!backend) {
      throw new Error('BACKEND_URL не задан');
    }

    if (params.receipt) {
      this.validateReceipt(params.receipt, amount);
    }

    const data = await this.request('Init', {
      Amount: amount,
      OrderId: params.orderNumber,
      Description: `Заказ ${params.orderNumber}`,
      PayType: 'O',
      SuccessURL: params.successUrl,
      FailURL: params.failUrl,
      NotificationURL: backend + '/payment/tbank/webhook',
      RedirectDueDate: new Date(Date.now() + params.ttlMinutes * 60000)
        .toISOString()
        .replace(/\.\d{3}Z$/, '+00:00'),

      ...(params.receipt ? { Receipt: params.receipt } : {}),
    });

    if (!data.PaymentId || !data.PaymentURL) {
      throw new BadGatewayException('Т-Банк не вернул ссылку на оплату');
    }

    return {
      paymentId: String(data.PaymentId),
      paymentUrl: data.PaymentURL,
    };
  }

  /**
   * Возврат денег по оплаченному платежу.
   *
   * Полный возврат:
   * Без явного чека Amount не передаётся.
   *
   * Частичный возврат:
   * передаётся Amount и, при необходимости, Receipt.
   *
   * ExternalRequestId должен оставаться одинаковым
   * при повторе одной и той же операции.
   */
  async refundPayment(
    paymentId: string,
    amountKopecks: number,
    options: TbankRefundOptions = {},
  ): Promise<BankResponse> {
    if (!paymentId?.trim()) {
      throw new BadRequestException('Не указан идентификатор платежа');
    }

    if (!Number.isSafeInteger(amountKopecks) || amountKopecks <= 0) {
      throw new BadRequestException('Некорректная сумма возврата');
    }

    // Получаем фактическое состояние платежа,
    // а не доверяем только сумме заказа в БД.
    const state = await this.getState(paymentId);

    if (String(state.PaymentId) !== paymentId) {
      throw new BadGatewayException('Идентификатор платежа не совпадает');
    }

    if (options.orderNumber && state.OrderId !== options.orderNumber) {
      throw new BadGatewayException('Платёж относится к другому заказу');
    }

    if (state.Status === 'REFUNDED') {
      throw new BadRequestException(
        'Деньги по платежу уже возвращены полностью',
      );
    }

    if (state.Status !== 'CONFIRMED' && state.Status !== 'PARTIAL_REFUNDED') {
      throw new BadRequestException(
        `Возврат недоступен для статуса ${state.Status}`,
      );
    }

    if (options.remainingKop !== undefined && options.remainingKop !== state.Amount) {
      throw new BadRequestException('Остаток в Т-Банке и заказе различается. Сверьте возвраты в банке.');
    }

    // Автоматически определяем полный возврат
    // только для исходного подтверждённого платежа.
    // После частичного возврата требуется отдельная
    // сверка оставшейся суммы с банком.
    const isFullRefund =
      options.full ??
      (state.Status === 'CONFIRMED' && state.Amount === amountKopecks);

    if (state.Status === 'CONFIRMED') {
      if (!Number.isSafeInteger(state.Amount) || state.Amount <= 0) {
        throw new BadGatewayException('Банк вернул некорректную сумму платежа');
      }

      if (amountKopecks > state.Amount) {
        throw new BadRequestException(
          `Сумма возврата превышает сумму платежа (${state.Amount / 100} ₽)`,
        );
      }
    }

    if (
      isFullRefund &&
      (state.Status !== 'CONFIRMED' || state.Amount !== amountKopecks)
    ) {
      throw new BadRequestException(
        'Невозможно подтвердить сумму полного возврата',
      );
    }

    if (options.receipt) {
      this.validateReceipt(options.receipt, amountKopecks);
    }

    if (
      options.externalRequestId !== undefined &&
      (!options.externalRequestId.trim() ||
        options.externalRequestId.length > 255)
    ) {
      throw new BadRequestException('Некорректный ExternalRequestId');
    }

    const payload: Record<string, unknown> = {
      PaymentId: paymentId,
    };

    // Касса может требовать явный чек и при возврате всей суммы.
    if (!isFullRefund || options.receipt) {
      payload.Amount = amountKopecks;

      if (options.receipt) {
        payload.Receipt = options.receipt;
      }
    }

    if (options.externalRequestId) {
      payload.ExternalRequestId = options.externalRequestId;
    }

    const result = await this.request('Cancel', payload, true);

    const expectedStatuses = isFullRefund
      ? ['REFUNDED']
      : ['PARTIAL_REFUNDED', 'REFUNDED'];

    if (!expectedStatuses.includes(result.Status)) {
      throw new BadGatewayException(
        `Банк вернул статус ${result.Status}. Перед повторным возвратом проверьте состояние платежа.`,
      );
    }

    return result;
  }

  /**
   * Явный полный возврат.
   */
  refundFullPayment(
    paymentId: string,
    amountKopecks: number,
    externalRequestId?: string,
  ): Promise<BankResponse> {
    return this.refundPayment(paymentId, amountKopecks, {
      full: true,
      externalRequestId,
    });
  }

  /**
   * Явный частичный возврат.
   */
  refundPartialPayment(
    paymentId: string,
    amountKopecks: number,
    receipt?: TbankReceipt,
    externalRequestId?: string,
  ): Promise<BankResponse> {
    return this.refundPayment(paymentId, amountKopecks, {
      full: false,
      receipt,
      externalRequestId,
    });
  }

  /**
   * Получение фактического состояния платежа.
   */
  getState(paymentId: string) {
    return this.request('GetState', { PaymentId: paymentId }, false, true);
  }

  /**
   * Формирование причины отказа банка.
   */
  describeDecline(data: {
    ErrorCode?: unknown;
    Message?: unknown;
    Details?: unknown;
  }): string | undefined {
    const code = data.ErrorCode == null ? '' : String(data.ErrorCode);

    if (!code || code === '0') {
      return undefined;
    }

    const text = [data.Message, data.Details].find(
      (value): value is string =>
        typeof value === 'string' && value.trim() !== '' && value !== 'None',
    );

    return `${(text ?? 'Отказ банка')
      .trim()
      .replace(/\.$/, '')} (код ${code})`.slice(0, 300);
  }

  /**
   * Преобразование банковского статуса
   * во внутренний статус приложения.
   */
  mapStatus(status: string): PaymentStatus {
    switch (status) {
      case 'CONFIRMED':
      case 'PARTIAL_REFUNDED':
        return 'PAID';

      case 'REFUNDED':
        return 'REFUNDED';

      case 'REJECTED':
        return 'FAILED';

      case 'CANCELED':
      case 'REVERSED':
      case 'DEADLINE_EXPIRED':
        return 'CANCELED';

      default:
        return 'PENDING';
    }
  }
}
