import { TbankPayService } from './tbank-pay.service';
import { buildTbankReceipt } from './tbank-receipt';

const order = {
  email: 'buyer@example.com',
  phone: '+79991234567',
  total: 18140,
  deliveryTotal: 240,
  discountAmount: 0,
  refundedAmount: 0,
  items: [
    {
      id: 'a',
      name: 'Пуховик',
      size: 'M',
      price: 17900,
      discount: 0,
      quantity: 1,
    },
  ],
};

describe('Т-Банк с онлайн-кассой', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = {
      ...env,
      TBANK_TAXATION: 'usn_income',
      TBANK_TAX: 'none',
      TBANK_FFD: '1.2',
      TBANK_PAYMENT_METHOD: 'full_prepayment',
      TBANK_TERMINAL_KEY: 'test',
      TBANK_PASSWORD: 'test',
      BACKEND_URL: 'https://example.com/api',
    };
  });
  afterEach(() => {
    process.env = env;
  });

  it('передаёт чек в Init и при возврате всей суммы в Cancel', async () => {
    const service = new TbankPayService();
    const data = {
      Success: true,
      ErrorCode: '0',
      PaymentId: '1',
      OrderId: 'test',
      Amount: 1814000,
    };
    const post = jest
      .spyOn((service as any).http, 'post')
      .mockResolvedValueOnce({
        data: { ...data, PaymentURL: 'https://example.com' },
      })
      .mockResolvedValueOnce({ data: { ...data, Status: 'CONFIRMED' } })
      .mockResolvedValueOnce({ data: { ...data, Status: 'REFUNDED' } });
    const receipt = buildTbankReceipt(order);
    expect(receipt).toMatchObject({
      Email: order.email,
      Taxation: 'usn_income',
      Items: [
        {
          Name: 'Пуховик, M',
          Price: 1790000,
          Quantity: 1,
          Amount: 1790000,
          Tax: 'none',
        },
        { Name: 'Доставка', Amount: 24000, PaymentObject: 'service' },
      ],
    });
    await service.registerOrder({
      orderNumber: 'test',
      amount: order.total,
      successUrl: 's',
      failUrl: 'f',
      ttlMinutes: 15,
      receipt,
    });
    await service.refundPayment('1', 1814000, {
      full: true,
      receipt: buildTbankReceipt(order, 1814000),
      orderNumber: 'test',
      remainingKop: 1814000,
    });
    for (const method of ['Init', 'Cancel']) {
      expect(post).toHaveBeenCalledWith(
        expect.stringContaining('/' + method),
        expect.objectContaining({ Amount: 1814000, Receipt: receipt }),
      );
    }
  });

  it('различает доставку, товар и остаток', () => {
    expect(buildTbankReceipt(order, 24000)?.Items.map((i) => i.Name)).toEqual([
      'Доставка',
    ]);
    expect(buildTbankReceipt(order, 1790000)?.Items.map((i) => i.Name)).toEqual(
      ['Пуховик, M'],
    );
    const rest = { ...order, refundedAmount: 240 };
    expect(buildTbankReceipt(rest, 1790000)?.Items.map((i) => i.Name)).toEqual([
      'Пуховик, M',
    ]);
    expect(() => buildTbankReceipt(rest, 24000)).toThrow('позиции');
  });

  it('учитывает скидку товара и неделимый остаток промокода', () => {
    const sale = {
      ...order,
      items: [{ ...order.items[0], price: 100, quantity: 2, discount: 10 }],
      discountAmount: 0.01,
      total: 419.99,
    };
    expect(buildTbankReceipt(sale)?.Items.map((i) => i.Amount)).toEqual([
      8999, 9000, 24000,
    ]);
  });

  it('не выбирает между разными позициями одинаковой стоимости', () => {
    const same = { ...order, deliveryTotal: 17900, total: 35800 };
    expect(() => buildTbankReceipt(same, 1790000)).toThrow('однозначно');
  });

  it('не подставляет вымышленные реквизиты', () => {
    delete process.env.TBANK_TAX;
    expect(() => buildTbankReceipt(order)).toThrow('настройки');
    delete process.env.TBANK_TAXATION;
    delete process.env.TBANK_FFD;
    delete process.env.TBANK_PAYMENT_METHOD;
    expect(buildTbankReceipt(order)).toBeUndefined();
  });

  it('при отказе 309 не отправляет повторный Cancel', async () => {
    const service = new TbankPayService();
    const post = jest
      .spyOn((service as any).http, 'post')
      .mockResolvedValueOnce({
        data: {
          Success: true,
          ErrorCode: '0',
          PaymentId: '1',
          Status: 'CONFIRMED',
          Amount: 1814000,
        },
      })
      .mockResolvedValueOnce({
        data: {
          Success: false,
          ErrorCode: '309',
          Details: '{request.validate.expected.receipt}',
        },
      });
    await expect(service.refundPayment('1', 1814000)).rejects.toThrow(
      'фискальный чек',
    );
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1]).not.toHaveProperty('Amount');
  });
});
