import { assessDispatch, dispatchFingerprint } from './cdek-dispatch.util';
import { DeliveryService } from './delivery.service';
import { AdminOrdersService } from '../admin/orders/admin-orders.service';
import { OrdersService } from '../orders/orders.service';

const order = () => ({ orderNumber: 'SALIY1', status: 'CONFIRMED', isPaid: true, inventoryReleased: false, cdekUuid: 'uuid', cdekNumber: '123', deliveryType: 'CDEK_PICKUP', pickupPoint: 'MSK1', cdekCityCode: 44, items: [{name: 'JACKET', size: 'L', quantity: 1}] });
const remote = () => ({entity: {uuid: 'uuid', number: 'SALIY1', cdek_number: '123', statuses: [{code: 'CREATED'}], delivery_point: 'MSK1', to_location: {code: 44}, packages: [{items: [{name: 'JACKET (L)', amount: 1}]}]}, requests: [{type: 'CREATE', state: 'SUCCESSFUL'}]});

describe('CDEK dispatch safety', () => {
  it('allows only a matching, paid, reserved order', () => expect(assessDispatch(order(), remote())).toBeNull());
  it('allows a paid preorder without a readiness mark when its invoice matches', () => {
    const preorder = {...order(), items: [{name: 'JACKET', size: 'L', quantity: 1, isPreorder: true}]};
    expect(assessDispatch(preorder, remote())).toBeNull();
    expect(assessDispatch({...preorder, isPaid: false}, remote())).not.toBeNull();
    expect(assessDispatch({...preorder, status: 'CANCELLED'}, remote())).not.toBeNull();
  });
  it('creates an invoice automatically for a paid preorder without a readiness mark', async () => {
    const preorder = {...order(), cdekUuid: null, items: [{name: 'JACKET', size: 'L', quantity: 1, price: 100, isPreorder: true}]};
    const context = {
      prisma: {order: {findUnique: jest.fn().mockResolvedValue(preorder), update: jest.fn()}},
      deliveryService: {createCdekOrder: jest.fn().mockResolvedValue({uuid: 'new-uuid', cdekNumber: null})},
      logger: {log: jest.fn(), warn: jest.fn()},
    };
    await (OrdersService.prototype as any).createCdekInvoiceForOrder.call(context, 'SALIY1');
    expect(context.deliveryService.createCdekOrder).toHaveBeenCalledTimes(1);
    expect(context.prisma.order.update).toHaveBeenCalledWith(expect.objectContaining({data: {cdekUuid: 'new-uuid'}}));
  });
  it.each(['CANCELLED', 'REFUNDED', 'DELIVERED', 'PAYMENT_FAILED'])('rejects %s even with an active invoice', status => expect(assessDispatch({...order(), status}, remote())).not.toBeNull());
  it('rejects unreserved and unpaid orders', () => {
    expect(assessDispatch({...order(), isPaid: false}, remote())).not.toBeNull();
    expect(assessDispatch({...order(), inventoryReleased: true}, remote())).not.toBeNull();
  });
  it('invalidates cached approval on size and address changes', () => {
    expect(dispatchFingerprint({...order(), pickupPoint: 'OTHER'})).not.toBe(dispatchFingerprint(order()));
    expect(dispatchFingerprint({...order(), items: [{name: 'JACKET', size: 'M', quantity: 1}]})).not.toBe(dispatchFingerprint(order()));
  });
  it('rejects mismatching size, address and pending deletion', () => {
    const r = remote(); r.entity.packages[0].items[0].name = 'JACKET (M)';
    expect(assessDispatch(order(), r)).not.toBeNull();
    expect(assessDispatch({...order(), pickupPoint: 'OTHER'}, remote())).not.toBeNull();
    const pending = remote(); pending.requests.push({type: 'DELETE', state: 'ACCEPTED'});
    expect(assessDispatch(order(), pending)).not.toBeNull();
  });
  it('does not accept an HTTP-successful but rejected deletion', async () => {
    const service = new DeliveryService({} as any, {} as any, {} as any);
    jest.spyOn(service as any, 'cdekRequest').mockResolvedValueOnce(remote()).mockResolvedValueOnce({requests: [{type: 'DELETE', state: 'INVALID', errors: [{message: 'denied'}]}]});
    await expect(service.deleteCdekOrder('uuid')).rejects.toThrow('denied');
  });
  it('never sends DELETE for an invoice already handed to CDEK', async () => {
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const shipped = remote(); shipped.entity.statuses[0].code = 'RECEIVED_AT_SHIPMENT_WAREHOUSE';
    const request = jest.spyOn(service as any, 'cdekRequest').mockResolvedValue(shipped);
    await expect(service.deleteCdekOrder('uuid')).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('shows the latest carrier status and blocks recreation when the saved status is still CREATED', async () => {
    const local = { ...order(), cdekStatus: 'CREATED', cdekStatusName: 'Создан' };
    const invoice = remote();
    const carrierOrder = {
      ...invoice,
      entity: {
        ...invoice.entity,
        statuses: [
          { code: 'CREATED', date_time: '2026-12-08T10:00:00+05:00' },
          { code: 'READY_FOR_SHIPMENT_IN_SENDER_CITY', date_time: '2026-12-10T10:00:00+05:00' },
        ],
      },
    };
    const prisma = {
      order: { findUnique: jest.fn().mockResolvedValue(local) },
      setting: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
    };
    const delivery = new DeliveryService({} as any, {} as any, prisma as any);
    const request = jest.spyOn(delivery as any, 'cdekRequest').mockResolvedValue(carrierOrder);
    const admin = new AdminOrdersService(prisma as any, {} as any, delivery, {} as any);

    const detail = await admin.findByNumber(local.orderNumber);
    expect(detail.cdekDispatch).toMatchObject({
      allowed: false,
      carrierStatus: {
        name: 'СДЭК принял посылку и готовит её к отправке',
        handedOver: true,
        canRecreate: false,
      },
    });
    await expect(delivery.deleteCdekOrder(local.cdekUuid)).rejects.toThrow('СДЭК принял посылку');
    expect(request.mock.calls.map(([method]) => method)).toEqual(['GET', 'GET']);
  });
  it('does not clear an old UUID or create another invoice after failed deletion', async () => {
    const prisma = {order: {findUnique: jest.fn().mockResolvedValue(order()), update: jest.fn()}};
    const delivery = {isCdekShipped: () => false, deleteCdekOrder: jest.fn().mockRejectedValue(new Error('delete pending'))};
    const admin = new AdminOrdersService(prisma as any, {} as any, delivery as any, {} as any);
    const create = jest.spyOn(admin, 'createCdekInvoice');
    await expect(admin.recreateCdekInvoice('SALIY1')).rejects.toThrow('delete pending');
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
  it('downloads the existing PDF after handoff without checking dispatch readiness', async () => {
    const prisma = {order: {findUnique: jest.fn().mockResolvedValue({...order(), status: 'SHIPPED'})}};
    const pdf = Buffer.from('%PDF');
    const delivery = {verifyDispatch: jest.fn(), getCdekWaybillPdf: jest.fn().mockResolvedValue(pdf)};
    const admin = new AdminOrdersService(prisma as any, {} as any, delivery as any, {} as any);
    await expect(admin.getWaybillPdf('SALIY1')).resolves.toEqual(pdf);
    expect(delivery.getCdekWaybillPdf).toHaveBeenCalledWith('uuid');
    expect(delivery.verifyDispatch).not.toHaveBeenCalled();
  });
  it('does not return a PDF if the invoice was replaced while it was generated', async () => {
    const findUnique = jest.fn().mockResolvedValueOnce(order()).mockResolvedValueOnce({...order(), cdekUuid: 'new-uuid'});
    const prisma = {order: {findUnique}};
    const delivery = {getCdekWaybillPdf: jest.fn().mockResolvedValue(Buffer.from('%PDF'))};
    const admin = new AdminOrdersService(prisma as any, {} as any, delivery as any, {} as any);
    await expect(admin.getWaybillPdf('SALIY1')).rejects.toThrow('Накладная изменилась во время подготовки PDF');
  });
  it('does not reuse approval after an order change or expired check', async () => {
    const value = {allowed: true, checkedAt: new Date().toISOString(), fingerprint: dispatchFingerprint(order())};
    const prisma = {setting: {findUnique: jest.fn().mockResolvedValue({value: JSON.stringify(value)})}};
    const service = new DeliveryService({} as any, {} as any, prisma as any);
    expect((await service.verifyDispatch({...order(), pickupPoint: 'OTHER'})).allowed).toBe(false);
    value.checkedAt = new Date(Date.now() - 21 * 60000).toISOString();
    prisma.setting.findUnique.mockResolvedValue({value: JSON.stringify(value)});
    expect((await service.verifyDispatch(order())).allowed).toBe(false);
  });
});
