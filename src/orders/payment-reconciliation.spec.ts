import { Logger } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { TbankPayService } from '../payment/tbank-pay.service';
import { YandexPayService } from '../payment/yandex-pay.service';

function setup(overrides: Record<string, unknown> = {}) {
  const order: any = {
    orderNumber: 'SALIY1',
    paymentMethod: 'CARD_ONLINE',
    paymentId: 'pay-1',
    status: 'PENDING',
    isPaid: false,
    inventoryReleased: false,
    total: 18195,
    refundedAmount: 0,
    cancelReason: null,
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
    ...overrides,
  };
  const getState = jest.fn().mockResolvedValue({
    Status: 'NEW',
    PaymentId: 'pay-1',
    OrderId: 'SALIY1',
    Amount: 1819500,
  });
  const getOrder = jest.fn().mockResolvedValue({
    paymentStatus: 'PENDING',
    orderAmount: 18195,
    methodType: null,
    reason: null,
  });
  const findMany = jest.fn().mockResolvedValue([structuredClone(order)]);
  const service: any = Object.assign(Object.create(OrdersService.prototype), {
    logger: new Logger('PaymentTest'),
    prisma: {
      order: {
        findMany,
        findUnique: jest.fn(async () => structuredClone(order)),
        findUniqueOrThrow: jest.fn(async () => structuredClone(order)),
      },
    },
    tbankPayService: {
      getState,
      mapStatus: TbankPayService.prototype.mapStatus,
      describeDecline: jest.fn(),
    },
    yandexPayService: {
      getOrder,
      mapStatus: YandexPayService.prototype.mapStatus,
      isConfigured: () => true,
    },
  });
  service.updatePaymentStatus = jest.fn(async (_number, status) => {
    if (status === 'PAID')
      Object.assign(order, { isPaid: true, status: 'CONFIRMED' });
    if (status === 'REFUNDED')
      Object.assign(order, {
        isPaid: false,
        status: 'REFUNDED',
        refundedAmount: order.total,
      });
  });
  service.releaseUnpaidOrder = jest.fn(async () => {
    if (order.isPaid || order.status !== 'PENDING') return false;
    Object.assign(order, { status: 'CANCELLED', inventoryReleased: true });
    return true;
  });
  return { service, order, getState, getOrder, findMany };
}

describe('Payment reconciliation', () => {
  afterEach(() => jest.restoreAllMocks());

  it('checks the bank before timeout and keeps a paid order', async () => {
    const t = setup();
    t.getState.mockResolvedValue({
      Status: 'CONFIRMED',
      PaymentId: 'pay-1',
      OrderId: 'SALIY1',
      Amount: 1819500,
    });
    await t.service.cancelExpiredOrders();
    expect(t.getState).toHaveBeenCalledWith('pay-1');
    expect(t.order.isPaid).toBe(true);
    expect(t.service.releaseUnpaidOrder).not.toHaveBeenCalled();
  });

  it('keeps the reservation if the bank is unavailable', async () => {
    const t = setup();
    t.getState.mockRejectedValue(new Error('timeout'));
    await t.service.cancelExpiredOrders();
    expect(t.service.releaseUnpaidOrder).not.toHaveBeenCalled();
    expect(t.order.inventoryReleased).toBe(false);
  });

  it('releases an expired unpaid order after a bank check', async () => {
    const t = setup();
    await t.service.cancelExpiredOrders();
    expect(t.order).toMatchObject({
      status: 'CANCELLED',
      inventoryReleased: true,
    });
    expect(t.getState.mock.invocationCallOrder[0]).toBeLessThan(
      t.service.releaseUnpaidOrder.mock.invocationCallOrder[0],
    );
  });

  it.each([
    'AUTHORIZED',
    'AUTHORIZING',
    'CONFIRMING',
    '3DS_CHECKING',
    'UNKNOWN_STATE',
  ])('does not release a payment being processed: %s', async (Status) => {
    const t = setup();
    t.getState.mockResolvedValue({
      Status,
      PaymentId: 'pay-1',
      OrderId: 'SALIY1',
      Amount: 1819500,
    });
    await t.service.cancelExpiredOrders();
    expect(t.service.releaseUnpaidOrder).not.toHaveBeenCalled();
  });

  it('does not release an order on a mismatched payment response', async () => {
    const t = setup();
    t.getState.mockResolvedValue({
      Status: 'CONFIRMED',
      PaymentId: 'other',
      OrderId: 'SALIY1',
      Amount: 1819500,
    });
    await t.service.cancelExpiredOrders();
    expect(t.service.updatePaymentStatus).not.toHaveBeenCalled();
    expect(t.service.releaseUnpaidOrder).not.toHaveBeenCalled();
  });

  it('releases abandoned orders without a bank session', async () => {
    const t = setup({ paymentId: null });
    await t.service.cancelExpiredOrders();
    expect(t.getState).not.toHaveBeenCalled();
    expect(t.service.releaseUnpaidOrder).toHaveBeenCalledTimes(1);
  });

  it('preserves a decline reason received during the final bank check', async () => {
    const t = setup();
    t.getState.mockResolvedValue({ Status: 'AUTH_FAIL', PaymentId: 'pay-1', OrderId: 'SALIY1', Amount: 1819500 });
    t.service.tbankPayService.describeDecline.mockReturnValue('Bank decline');
    t.service.noteDeclinedAttempt = jest.fn(async () => { t.order.cancelReason = 'Latest bank decline'; });
    await t.service.cancelExpiredOrders();
    expect(t.service.releaseUnpaidOrder.mock.calls[0][2]).toContain('Latest bank decline');
  });

  it('checks Yandex before timeout too', async () => {
    const t = setup({ paymentMethod: 'YANDEX_PAY' });
    t.getOrder.mockResolvedValue({
      paymentStatus: 'CAPTURED',
      orderAmount: 18195,
      methodType: null,
    });
    await t.service.cancelExpiredOrders();
    expect(t.order.isPaid).toBe(true);
    expect(t.service.releaseUnpaidOrder).not.toHaveBeenCalled();
  });

  it('returns the provider state and the reconciled order from the admin operation', async () => {
    const t = setup({ status: 'CANCELLED', inventoryReleased: true });
    t.getState.mockResolvedValue({
      Status: 'CONFIRMED',
      PaymentId: 'pay-1',
      OrderId: 'SALIY1',
      Amount: 1819500,
    });
    expect(await t.service.refreshOrderPayment('SALIY1')).toMatchObject({
      bankStatus: 'CONFIRMED',
      paymentStatus: 'PAID',
      bankAmount: 18195,
      isPaid: true,
      status: 'CONFIRMED',
    });
  });

  it('does not mark an order paid if the amount differs', async () => {
    const t = setup();
    t.getState.mockResolvedValue({
      Status: 'CONFIRMED',
      PaymentId: 'pay-1',
      OrderId: 'SALIY1',
      Amount: 1,
    });
    await expect(t.service.refreshOrderPayment('SALIY1')).rejects.toThrow();
    expect(t.service.updatePaymentStatus).not.toHaveBeenCalled();
  });

  it.each(['CARD_ONLINE', 'YANDEX_PAY'])(
    'rechecks late payments for %s but excludes manual cancellations from the query',
    async (method) => {
      const t = setup();
      const before = Date.now();
      if (method === 'CARD_ONLINE') await t.service.pollTbankPayments();
      else await t.service.pollYandexPayments();
      const where = t.findMany.mock.calls[0][0].where;
      expect(where).toMatchObject({
        isPaid: false,
        paymentMethod: method,
        paymentId: { not: null },
      });
      expect(where.OR[0]).toEqual({ status: 'PENDING' });
      const late = where.OR[1];
      expect(late.inventoryReleased).toBe(true);
      expect(late.createdAt.gte.getTime()).toBeGreaterThanOrEqual(
        before - 24 * 60 * 60 * 1000,
      );
      expect(late.OR[0]).toEqual({ status: 'PAYMENT_FAILED' });
      expect(late.OR[1].status).toBe('CANCELLED');
      expect(
        late.OR[1].OR.every(
          (c: any) => typeof c.cancelReason.startsWith === 'string',
        ),
      ).toBe(true);
    },
  );

  it('enforces a grace period even if timeout settings are inconsistent', () => {
    const t = setup();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      ORDER_PENDING_TIMEOUT_MIN: '5',
      ORDER_PAYMENT_LINK_TTL_MIN: '15',
    });
    expect(t.service.getPendingTimeoutMin()).toBe(25);
  });

  it('reconciles an automatically cancelled order when polling discovers a late payment', async () => {
    const t = setup({ status: 'CANCELLED', inventoryReleased: true });
    t.getState.mockResolvedValue({
      Status: 'CONFIRMED',
      PaymentId: 'pay-1',
      OrderId: 'SALIY1',
      Amount: 1819500,
    });
    await t.service.pollTbankPayments();
    expect(t.order.isPaid).toBe(true);
    expect(t.service.updatePaymentStatus).toHaveBeenCalledWith(
      'SALIY1',
      'PAID',
      'CONFIRMED',
      undefined,
    );
  });

  it('runs polling, expiry and alert retries under the same cross-worker lock', async () => {
    const t = setup();
    const calls: string[] = [];
    t.service.paymentMonitor = {
      runExclusive: jest.fn(async (_key, action) => action()),
      notifyStockIssue: jest.fn(),
    };
    t.service.pollTbankPayments = jest.fn(async () => {
      calls.push('tbank');
    });
    t.service.pollYandexPayments = jest.fn(async () => {
      calls.push('yandex');
    });
    t.service.cancelExpiredOrders = jest.fn(async () => {
      calls.push('expiry');
    });
    await t.service.reconcilePayments();
    expect(calls).toEqual(['tbank', 'yandex', 'expiry']);
    expect(t.service.paymentMonitor.runExclusive).toHaveBeenCalledWith(
      'cron:reconcile-payments',
      expect.any(Function),
    );
    expect(t.service.paymentMonitor.notifyStockIssue).toHaveBeenCalledWith(
      'SALIY1',
    );
  });
});
