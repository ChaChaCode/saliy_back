import { DeliveryService } from './delivery.service';
import { AdminOrdersService } from '../admin/orders/admin-orders.service';

const order = () => ({
  id: 'order', orderNumber: 'SALIY1', status: 'CONFIRMED', isPaid: true, inventoryReleased: false,
  cdekUuid: 'invoice', cdekNumber: '123', cdekStatus: 'CREATED', deliveryType: 'CDEK_PICKUP',
  discountAmount: 0, deliveryTotal: 100,
  items: [{name: 'JACKET', size: 'M', productId: 9, quantity: 1, price: 1000}],
});
const remote = () => ({entity: {
  uuid: 'invoice', number: 'SALIY1', cdek_number: '123', type: 1,
  recipient: {name: 'Recipient'}, statuses: [{code: 'CREATED'}],
  packages: [{package_id: 'package', number: '1', weight: 500, length: 30, width: 20, height: 10,
    items: [{name: 'JACKET (L)', ware_key: '9', amount: 1, weight: 200, cost: 1000, payment: {value: 0}}]}],
}, requests: [{type: 'CREATE', state: 'SUCCESSFUL', request_uuid: 'create'}]});

describe('Update CDEK composition without replacing its track', () => {
  afterEach(() => jest.useRealTimers());

  it('updates the existing package and preserves the invoice identifier and packaging', async () => {
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const request = jest.spyOn(service as any, 'cdekRequest')
      .mockResolvedValueOnce(remote())
      .mockResolvedValueOnce({requests: [{type: 'UPDATE', state: 'SUCCESSFUL', request_uuid: 'update'}]});
    await service.updateCdekOrderItems(order());
    expect(request.mock.calls.map(c => c[0])).toEqual(['GET', 'PATCH']);
    expect(request).toHaveBeenLastCalledWith('PATCH', '/orders', expect.objectContaining({
      uuid: 'invoice', type: 1, recipient: {name: 'Recipient'},
      packages: [expect.objectContaining({package_id: 'package', number: '1', weight: 500, length: 30, width: 20, height: 10,
        items: [expect.objectContaining({name: 'JACKET (M)', ware_key: '9', amount: 1})]})],
    }));
  });

  it('waits for its own update instead of accepting an earlier successful request', async () => {
    jest.useFakeTimers();
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const request = jest.spyOn(service as any, 'cdekRequest')
      .mockResolvedValueOnce(remote())
      .mockResolvedValueOnce({requests: [{type: 'UPDATE', state: 'ACCEPTED', request_uuid: 'new'}]})
      .mockResolvedValueOnce({requests: [{type: 'UPDATE', state: 'SUCCESSFUL', request_uuid: 'old'}]})
      .mockResolvedValueOnce({requests: [{type: 'UPDATE', state: 'SUCCESSFUL', request_uuid: 'new'}]});
    let completed = false;
    const pending = service.updateCdekOrderItems(order()).then(() => {completed = true;});
    await jest.advanceTimersByTimeAsync(500);
    expect(completed).toBe(false);
    await jest.advanceTimersByTimeAsync(500);
    await pending;
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('reports an asynchronous rejection', async () => {
    jest.useFakeTimers();
    const service = new DeliveryService({} as any, {} as any, {} as any);
    jest.spyOn(service as any, 'cdekRequest').mockResolvedValueOnce(remote())
      .mockResolvedValueOnce({requests: [{type: 'UPDATE', state: 'ACCEPTED', request_uuid: 'new'}]})
      .mockResolvedValueOnce({requests: [{type: 'UPDATE', state: 'INVALID', request_uuid: 'new', errors: [{message: 'denied'}]}]});
    const rejection = expect(service.updateCdekOrderItems(order())).rejects.toThrow('denied');
    await jest.advanceTimersByTimeAsync(500);
    await rejection;
  });

  it.each(['RECEIVED_AT_SHIPMENT_WAREHOUSE', 'REMOVED'])('never updates an invoice in %s', async status => {
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const response = remote(); response.entity.statuses[0].code = status;
    const request = jest.spyOn(service as any, 'cdekRequest').mockResolvedValue(response);
    await expect(service.updateCdekOrderItems(order())).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not replace a missing package identifier with a new package', async () => {
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const response: any = remote(); delete response.entity.packages[0].package_id;
    const request = jest.spyOn(service as any, 'cdekRequest').mockResolvedValue(response);
    await expect(service.updateCdekOrderItems(order())).rejects.toThrow('упаковку');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('saving a size keeps UUID/track, including when synchronization fails=%s', async fails => {
    const old = {...order(), items: [{...order().items[0], size: 'L'}]};
    const updated = order();
    const product = {id: 9, name: 'JACKET', isActive: true, stock: {L: 10, M: 10}, price: 1000, discount: 0, color: null};
    const tx = {
      $queryRaw: jest.fn(), order: {findUnique: jest.fn().mockResolvedValue(old), update: jest.fn().mockResolvedValue(updated)},
      product: {findUnique: jest.fn().mockResolvedValue(product), findFirst: jest.fn().mockResolvedValue(product), update: jest.fn()},
      orderItem: {deleteMany: jest.fn(), createMany: jest.fn()},
    };
    const prisma = {order: {findUnique: jest.fn().mockResolvedValueOnce(old).mockResolvedValue(updated)}, $transaction: (cb: any) => cb(tx)};
    const delivery = {
      isCdekShipped: () => false, deleteCdekOrder: jest.fn(), createCdekOrder: jest.fn(),
      updateCdekOrderItems: fails ? jest.fn().mockRejectedValue(new Error('denied')) : jest.fn().mockResolvedValue(undefined),
      verifyDispatch: jest.fn().mockResolvedValue({allowed: true}),
    };
    const admin = new AdminOrdersService(prisma as any, {} as any, delivery as any, {} as any);
    const result = await admin.updateOrderItems('SALIY1', [{productId: 9, size: 'M', quantity: 1}]);
    expect(result).toMatchObject({cdekUuid: 'invoice', cdekNumber: '123', items: [{size: 'M'}]});
    expect(delivery.updateCdekOrderItems).toHaveBeenCalledWith(updated);
    expect(delivery.deleteCdekOrder).not.toHaveBeenCalled();
    expect(delivery.createCdekOrder).not.toHaveBeenCalled();
    if (fails) expect(result).toHaveProperty('cdekSyncError', expect.stringContaining('denied'));
    else expect(delivery.verifyDispatch).toHaveBeenCalledWith(updated, true);
  });
});
