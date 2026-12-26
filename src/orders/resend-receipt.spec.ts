import { BadGatewayException, BadRequestException, NotFoundException } from '@nestjs/common';
import { OrdersService } from './orders.service';

function setup(overrides: Record<string, unknown> = {}) {
  const order = {
    orderNumber: 'SALIY1', email: 'buyer@example.com', firstName: 'Test', lastName: 'Buyer',
    isPaid: true, status: 'CONFIRMED', paymentMethod: 'CARD_ONLINE',
    subtotal: 17900, discountAmount: 0, deliveryTotal: 295, total: 18195,
    items: [{ name: 'Puffer', size: 'L', quantity: 1, price: 17900, isPreorder: false }],
    ...overrides,
  };
  const findUnique = jest.fn().mockResolvedValue(order);
  const send = jest.fn().mockResolvedValue(true);
  const service: OrdersService = Object.assign(Object.create(OrdersService.prototype), {
    prisma: { order: { findUnique } },
    emailService: { sendOrderConfirmation: send },
    logger: { log: jest.fn(), warn: jest.fn() },
  });
  return { service, order, send, findUnique };
}

describe('Resend paid order receipt', () => {
  it('resends the existing template to the email stored in the order', async () => {
    const t = setup();
    expect(await t.service.resendPaidOrderReceipt('SALIY1')).toEqual({
      success: true, orderNumber: 'SALIY1', sentTo: 'buyer@example.com',
    });
    expect(t.send).toHaveBeenCalledWith('buyer@example.com', expect.objectContaining({
      orderNumber: 'SALIY1', total: 18195, deliveryPrice: 295,
      items: [expect.objectContaining({ name: 'Puffer', size: 'L', quantity: 1 })],
    }));
    expect(t.findUnique).toHaveBeenCalledTimes(1);
    expect(t.order.status).toBe('CONFIRMED');
  });

  it('reports SMTP failure instead of claiming the receipt was sent', async () => {
    const t = setup();
    t.send.mockResolvedValue(false);
    await expect(t.service.resendPaidOrderReceipt('SALIY1')).rejects.toBeInstanceOf(BadGatewayException);
  });

  it.each([
    { isPaid: false, status: 'PENDING' },
    { isPaid: true, status: 'CANCELLED' },
    { isPaid: false, status: 'REFUNDED' },
    { isPaid: true, status: 'PAYMENT_FAILED' },
  ])('does not send a payment confirmation for an invalid order: %j', async overrides => {
    const t = setup(overrides);
    await expect(t.service.resendPaidOrderReceipt('SALIY1')).rejects.toBeInstanceOf(BadRequestException);
    expect(t.send).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing order', async () => {
    const t = setup();
    t.findUnique.mockResolvedValue(null);
    await expect(t.service.resendPaidOrderReceipt('missing')).rejects.toBeInstanceOf(NotFoundException);
    expect(t.send).not.toHaveBeenCalled();
  });
});
