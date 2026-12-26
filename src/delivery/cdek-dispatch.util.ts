export function dispatchFingerprint(order: any): string {
  return JSON.stringify([order.orderNumber, order.status, order.isPaid, order.inventoryReleased,
    order.cdekUuid, order.cdekNumber, order.pickupPoint, order.cdekCityCode, order.deliveryType,
    order.cdekStatus, order.cdekStatusDate,
    order.items.map(i => [i.name, i.size, i.quantity, i.isPreorder])]);
}

type CdekStatus = { code?: string; name?: string; date_time?: string };

export function latestCdekStatus(statuses: CdekStatus[] = []): CdekStatus | undefined {
  return statuses.reduce<CdekStatus | undefined>((latest, status) => {
    const date = Date.parse(status.date_time ?? '');
    const latestDate = Date.parse(latest?.date_time ?? '');
    return !latest || (Number.isFinite(date) && (!Number.isFinite(latestDate) || date > latestDate))
      ? status
      : latest;
  }, undefined);
}

export function canRecreateCdekWaybill(code: string | null | undefined): boolean {
  return code === 'CREATED' || code === 'INVALID' || code === 'REMOVED';
}

/** Local exclusion reasons describe the order; none imply a carrier API check. */
export function dispatchExclusionReason(order: any): string | null {
  switch (order.status) {
    case 'CANCELLED': return 'Заказ отменён';
    case 'REFUNDED': return 'Оформлен возврат средств';
    case 'PAYMENT_FAILED': return 'Оплата не прошла';
    case 'DELIVERED': return 'Заказ доставлен';
    case 'SHIPPED': return 'Заказ уже отправлен';
    case 'PENDING': return order.isPaid ? 'Заказ ожидает подтверждения' : 'Ожидает оплаты';
  }
  if (!order.isPaid) return 'Заказ не оплачен';
  if (order.inventoryReleased) return 'Резерв товаров освобождён; требуется проверка';
  if (order.deliveryType === 'STANDARD') return 'Почта России';
  if (order.deliveryType !== 'CDEK_PICKUP') return 'Для этого способа доставки печать накладной СДЭК недоступна';
  if (!order.cdekUuid) return 'Накладная СДЭК ещё не создана';
  if (!['CONFIRMED', 'PROCESSING'].includes(order.status)) return `Статус заказа: ${order.status}; требуется проверка`;
  return null;
}

export function cdekDispatchReason(status: {code?: string; name?: string} | undefined): string | null {
  switch (status?.code) {
    case 'CREATED': return null;
    case 'RECEIVED_AT_SHIPMENT_WAREHOUSE': return 'СДЭК принял посылку на склад отправления';
    case 'READY_FOR_SHIPMENT_IN_SENDER_CITY': return 'СДЭК принял посылку и готовит её к отправке';
    case 'DELIVERED':
    case 'RECEIVED': return 'Заказ доставлен';
    case 'REMOVED': return 'Накладная СДЭК удалена';
    case 'INVALID': return 'СДЭК отклонил накладную';
    case 'RETURNED':
    case 'RETURNED_TO_SENDER': return 'СДЭК: посылка возвращена отправителю';
    case 'ACCEPTED_AT_PICK_UP_POINT': return 'СДЭК: посылка прибыла в пункт выдачи';
    case 'READY_TO_BE_HANDED_OVER': return 'СДЭК: посылка готова к выдаче получателю';
    case 'TAKEN_BY_COURIER': return 'СДЭК: посылка передана курьеру';
    case 'NOT_DELIVERED': return 'СДЭК: посылка не вручена';
  }
  return status?.code ? `СДЭК: ${status.name || status.code}` : 'Статус накладной СДЭК не получен; требуется проверка';
}

export function assessDispatch(order: any, remote: any): string | null {
  const excluded = dispatchExclusionReason(order);
  if (excluded) return excluded;
  const entity = remote.entity || {};
  if (entity.uuid !== order.cdekUuid || entity.number !== order.orderNumber) return 'Не совпадает текущая накладная';
  if (!entity.cdek_number || (order.cdekNumber && String(entity.cdek_number) !== order.cdekNumber)) return 'Не совпадает трек';
  const carrierReason = cdekDispatchReason(latestCdekStatus(entity.statuses));
  if (carrierReason) return carrierReason;
  if (!remote.requests?.some(r => r.type === 'CREATE' && r.state === 'SUCCESSFUL') || remote.requests.some(r => r.type === 'DELETE' || r.errors?.length || r.state !== 'SUCCESSFUL')) return 'Удаление, ошибка или незавершённая операция СДЭК';
  const normalize = (s: string) => s.replace(/[\s"']/g, '').toLowerCase();
  const group = (items: any[], site: boolean) => {
    const quantities: Record<string, number> = {};
    for (const i of items) {
      const key = normalize(i.name + (site && i.size ? ` (${i.size})` : ''));
      quantities[key] = (quantities[key] || 0) + (site ? i.quantity : i.amount);
    }
    return JSON.stringify(Object.entries(quantities).sort());
  };
  if (group(order.items, true) !== group((entity.packages || []).flatMap(p => p.items || []), false)) return 'Не совпадают размер или состав';
  if (order.deliveryType !== 'CDEK_PICKUP') return 'Способ доставки не соответствует накладной СДЭК';
  if (entity.delivery_point !== order.pickupPoint) return `Не совпадает ПВЗ: на сайте ${order.pickupPoint || 'не указан'}, в СДЭК ${entity.delivery_point || 'не указан'}; требуется проверка`;
  if (order.cdekCityCode && entity.to_location?.code !== order.cdekCityCode) return `Не совпадает город: на сайте ${order.cdekCityCode}, в СДЭК ${entity.to_location?.code ?? 'не указан'}; требуется проверка`;
  return null;
}
