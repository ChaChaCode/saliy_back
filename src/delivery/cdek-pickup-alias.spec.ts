import { DeliveryService } from './delivery.service';
import { dispatchFingerprint } from './cdek-dispatch.util';

describe('CDEK changes the code of a pickup point', () => {
  const order = () => ({id: 'order', orderNumber: 'SALIY1', status: 'CONFIRMED', isPaid: true, inventoryReleased: false,
    cdekUuid: 'uuid', cdekNumber: null, deliveryType: 'CDEK_PICKUP', pickupPoint: 'MIN39', cdekCityCode: 9220,
    updatedAt: new Date(), items: [{name: 'JACKET', size: 'M', quantity: 1}]});
  const remote = () => ({entity: {uuid: 'uuid', number: 'SALIY1', cdek_number: '123', delivery_point: 'MIN96', to_location: {code: 9220},
    statuses: [{code: 'CREATED'}], packages: [{items: [{name: 'JACKET (M)', amount: 1}]}]},
    requests: [{type: 'CREATE', state: 'SUCCESSFUL', warnings: [{code: 'v2_delivery_point_changed'}]}]});
  const point = (code: string, address: string) => ({code, status: code === 'MIN39' ? 'CLOSED' : 'ACTIVE',
    location: {address, city_code: 9220, country_code: 'BY'}});

  function setup(address: string, changed = 1) {
    const original = order(), current = {...original, pickupPoint: 'MIN96', cdekNumber: '123'};
    const prisma = {order: {updateMany: jest.fn().mockResolvedValue({count: changed}), findUnique: jest.fn().mockResolvedValue(current)},
      setting: {upsert: jest.fn()}};
    const service = new DeliveryService({} as any, {} as any, prisma as any);
    const request = jest.spyOn(service as any, 'cdekRequest').mockResolvedValueOnce(remote())
      .mockResolvedValueOnce([point('MIN39', 'ул. Олешева, 3')]).mockResolvedValueOnce([point('MIN96', address)]);
    return {original, current, prisma, service, request};
  }

  it('accepts CDEK replacement only when the closed and active points have the same address', async () => {
    const {service, original, current, prisma, request} = setup('ул. Олешева, 3');
    const check = await service.verifyDispatch(original, true);
    expect(check.allowed).toBe(true);
    expect(check.cdekNumber).toBe('123');
    expect(check.fingerprint).toBe(dispatchFingerprint(current));
    expect(original.pickupPoint).toBe('MIN96');
    expect(prisma.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({where: expect.objectContaining({pickupPoint: 'MIN39', cdekUuid: 'uuid'}), data: {pickupPoint: 'MIN96', cdekNumber: '123'}}));
    expect(request.mock.calls.every(c => c[0] === 'GET')).toBe(true);
  });

  it('does not silently accept a different street or building', async () => {
    const {service, original, prisma} = setup('ул. Другая, 10');
    const check = await service.verifyDispatch(original, true);
    expect(check.allowed).toBe(false);
    expect(check.reason).toContain('MIN39');
    expect(check.reason).toContain('MIN96');
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });

  it('does not overwrite a concurrent order edit', async () => {
    const {service, original, prisma} = setup('ул. Олешева, 3', 0);
    expect((await service.verifyDispatch(original, true)).allowed).toBe(false);
    expect(prisma.order.findUnique).not.toHaveBeenCalled();
    expect(original.pickupPoint).toBe('MIN39');
  });

  it('accepts a verified replacement at the same address when an old request has no warning', async () => {
    const {service, original, request, prisma} = setup('ул. Олешева, 3');
    const response: any = remote(); response.requests[0].warnings = [];
    request.mockReset().mockResolvedValueOnce(response)
      .mockResolvedValueOnce([point('MIN39', 'ул. Олешева, 3')])
      .mockResolvedValueOnce([point('MIN96', 'ул. Олешева, 3')]);
    expect((await service.verifyDispatch(original, true)).allowed).toBe(true);
    expect(prisma.order.updateMany).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('does not replace another active point even when the addresses match', async () => {
    const {service, original, request, prisma} = setup('ул. Олешева, 3');
    request.mockReset().mockResolvedValueOnce(remote())
      .mockResolvedValueOnce([{...point('MIN39', 'ул. Олешева, 3'), status: 'ACTIVE'}])
      .mockResolvedValueOnce([point('MIN96', 'ул. Олешева, 3')]);
    expect((await service.verifyDispatch(original, true)).allowed).toBe(false);
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });
});
