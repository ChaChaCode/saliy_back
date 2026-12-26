import { PaymentMonitorService } from './payment-monitor.service';
jest.mock('../prisma/prisma.service', () => ({ PrismaService: class {} }));

const mockClient = {
  query: jest.fn(),
  release: jest.fn(),
  on: jest.fn(),
  removeListener: jest.fn(),
};
const mockPool = { connect: jest.fn(), end: jest.fn(), on: jest.fn() };
jest.mock('pg', () => ({
  ...jest.requireActual('pg'),
  Pool: jest.fn().mockImplementation(() => mockPool),
}));

describe('Payment monitor locks and alerts', () => {
  let prisma: any;
  let monitor: PaymentMonitorService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPool.connect.mockResolvedValue(mockClient);
    mockClient.query.mockResolvedValue({ rows: [{ acquired: true }] });
    prisma = {
      setting: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
      },
      order: {
        findUnique: jest
          .fn()
          .mockResolvedValue({
            isPaid: true,
            inventoryReleased: true,
            status: 'PROCESSING',
            cancelReason: 'No L',
          }),
      },
    };
    monitor = new PaymentMonitorService(prisma);
    jest.replaceProperty(process, 'env', {
      ...process.env,
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_PAYMENT_ALERT_CHAT_ID: 'test-chat',
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('skips a job held by another worker', async () => {
    mockClient.query.mockResolvedValueOnce({ rows: [{ acquired: false }] });
    const action = jest.fn();
    await monitor.runExclusive('cron', action);
    expect(action).not.toHaveBeenCalled();
    expect(mockClient.release).toHaveBeenCalledWith(false);
    expect(mockClient.query).toHaveBeenCalledTimes(1);
  });

  it('does not overlap two passes in one process', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = monitor.runExclusive('cron', () => pending);
    const secondAction = jest.fn();
    await monitor.runExclusive('cron', secondAction);
    expect(secondAction).not.toHaveBeenCalled();
    finish();
    await first;
    expect(mockPool.connect).toHaveBeenCalledTimes(1);
  });

  it('unlocks and permits another pass after an error', async () => {
    await expect(
      monitor.runExclusive('cron', async () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    expect(mockClient.query).toHaveBeenLastCalledWith(
      'SELECT pg_advisory_unlock(hashtext($1))',
      ['cron'],
    );
    const action = jest.fn().mockResolvedValue('ok');
    expect(await monitor.runExclusive('cron', action)).toBe('ok');
  });

  it('destroys a connection if unlocking fails instead of returning a locked session to the pool', async () => {
    mockClient.query
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })
      .mockRejectedValueOnce(new Error('lost connection'));
    await monitor.runExclusive('cron', async () => undefined);
    expect(mockClient.release).toHaveBeenCalledWith(true);
  });

  it('remembers a successful alert in the database', async () => {
    const send = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({
        ok: true,
        json: async () => ({ ok: true }),
      } as Response);
    await monitor.notifyStockIssue('SALIY1');
    expect(send).toHaveBeenCalledTimes(1);
    expect(prisma.setting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { key: 'payment_stock_alert:SALIY1', value: 'sent' },
      }),
    );
    prisma.setting.findUnique.mockResolvedValue({ value: 'sent' });
    await monitor.notifyStockIssue('SALIY1');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retries an unsuccessful Telegram response on the next pass', async () => {
    const send = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: false }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true }),
      } as Response);
    await monitor.notifyStockIssue('SALIY1');
    expect(prisma.setting.upsert).not.toHaveBeenCalled();
    await monitor.notifyStockIssue('SALIY1');
    expect(send).toHaveBeenCalledTimes(2);
    expect(prisma.setting.upsert).toHaveBeenCalledTimes(1);
  });

  it('does not alert for an order whose reservation has been restored', async () => {
    prisma.order.findUnique.mockResolvedValue({
      isPaid: true,
      inventoryReleased: false,
      status: 'CONFIRMED',
    });
    const send = jest.spyOn(global, 'fetch');
    await monitor.notifyStockIssue('SALIY1');
    expect(send).not.toHaveBeenCalled();
  });
});
