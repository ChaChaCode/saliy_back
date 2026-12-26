import { dispatchExclusionReason, cdekDispatchReason, assessDispatch } from './cdek-dispatch.util';
import { DeliveryService } from './delivery.service';

const active = () => ({status: 'CONFIRMED', isPaid: true, inventoryReleased: false, deliveryType: 'CDEK_PICKUP', cdekUuid: 'uuid', items: []});

describe('Precise explanations for exclusion from CDEK printing', () => {
  it.each([
    ['CANCELLED', 'Заказ отменён'],
    ['REFUNDED', 'Оформлен возврат средств'],
    ['PAYMENT_FAILED', 'Оплата не прошла'],
    ['SHIPPED', 'Заказ уже отправлен'],
    ['DELIVERED', 'Заказ доставлен'],
    ['PENDING', 'Ожидает оплаты'],
  ])('describes %s separately', async (status, reason) => {
    const order = {...active(), status, isPaid: false};
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const request = jest.spyOn(service as any, 'cdekRequest');
    const result = await service.verifyDispatch(order);
    expect(result).toMatchObject({allowed: false, reason, checkedAt: null});
    expect(request).not.toHaveBeenCalled();
  });

  it('explains that a paid postal order does not require a CDEK invoice', async () => {
    const order = {...active(), deliveryType: 'STANDARD', cdekUuid: null};
    const service = new DeliveryService({} as any, {} as any, {} as any);
    const result = await service.verifyDispatch(order);
    expect(result.reason).toBe('Почта России');
    expect(result.checkedAt).toBeNull();
    expect(assessDispatch(order, {})).toBe(result.reason);
  });

  it('distinguishes an absent invoice from a released reservation', () => {
    expect(dispatchExclusionReason({...active(), cdekUuid: null})).toBe('Накладная СДЭК ещё не создана');
    expect(dispatchExclusionReason({...active(), inventoryReleased: true})).toContain('Резерв товаров освобождён');
  });

  it('reports the actual carrier state instead of claiming the order is not ready', () => {
    expect(cdekDispatchReason({code: 'RECEIVED'})).toBe('Заказ доставлен');
    expect(cdekDispatchReason({code: 'READY_TO_BE_HANDED_OVER'})).toContain('готова к выдаче');
    expect(cdekDispatchReason({code: 'SENT_TO_TRANSIT_CITY', name: 'Отправлен в транзитный город'})).toContain('Отправлен в транзитный город');
    expect(cdekDispatchReason({code: 'REMOVED'})).toBe('Накладная СДЭК удалена');
    expect(cdekDispatchReason({code: 'CREATED'})).toBeNull();
  });
});
