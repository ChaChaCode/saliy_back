import { BadRequestException } from '@nestjs/common';
import type { Order, OrderItem } from '@prisma/client';
import type { TbankReceipt, TbankReceiptItem } from './tbank-pay.service';
import { buildYandexCart } from './yandex-pay.cart';

type ReceiptOrder = Pick<
  Order,
  | 'email'
  | 'phone'
  | 'deliveryTotal'
  | 'discountAmount'
  | 'total'
  | 'refundedAmount'
> & {
  items: Pick<
    OrderItem,
    'id' | 'name' | 'size' | 'price' | 'discount' | 'quantity'
  >[];
};

const kop = (rub: number) => Math.round(rub * 100);

// Админка передаёт только сумму. Нельзя угадывать товар при совпадении цен.
function selectItems(items: TbankReceiptItem[], amount: number) {
  const total = items.reduce((sum, item) => sum + item.Amount, 0);
  if (amount === total) return items;
  const ambiguous = () =>
    new BadRequestException(
      'Нельзя однозначно определить позиции чека по сумме. Оформите возврат по позициям в Т-Банке и отметьте его вручную.',
    );
  // Для каждой суммы сохраняем единственный набор количеств или признак неоднозначности.
  let sums = new Map<number, number[] | null>([[0, []]]);
  let attempts = 0;
  for (const item of items) {
    const next = new Map<number, number[] | null>();
    for (const [sum, counts] of sums) {
      for (
        let n = 0;
        n <= item.Quantity && sum + n * item.Price <= amount;
        n++
      ) {
        if (++attempts > 20000) throw ambiguous();
        const value = sum + n * item.Price;
        next.set(value, counts && !next.has(value) ? [...counts, n] : null);
      }
    }
    sums = next;
  }
  const counts = sums.get(amount);
  if (!counts) throw ambiguous();
  return items.flatMap((item, i) =>
    counts[i]
      ? [{ ...item, Quantity: counts[i], Amount: item.Price * counts[i] }]
      : [],
  );
}

export function buildTbankReceipt(
  order: ReceiptOrder,
  refundKop?: number,
): TbankReceipt | undefined {
  const {
    TBANK_TAXATION: Taxation,
    TBANK_TAX: Tax,
    TBANK_FFD: FfdVersion,
    TBANK_PAYMENT_METHOD: PaymentMethod,
  } = process.env;
  if (!Taxation && !Tax && !FfdVersion && !PaymentMethod) return undefined;
  if (
    !Taxation ||
    !Tax ||
    !PaymentMethod ||
    !['1.05', '1.2'].includes(FfdVersion ?? '')
  ) {
    throw new BadRequestException('Проверьте настройки онлайн-кассы Т-Банка');
  }
  // Одинаковое распределение промокода при Init и Cancel, независимо от порядка строк БД.
  const cart = buildYandexCart(
    [...order.items]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((item) => ({
        productId: item.id,
        title: item.size ? `${item.name}, ${item.size}` : item.name,
        quantity: item.quantity,
        totalKop: kop(
          Math.floor(item.price - (item.price * item.discount) / 100) *
            item.quantity,
        ),
      })),
    kop(order.discountAmount),
    kop(order.deliveryTotal),
    kop(order.total),
  );
  let items = cart.items
    .map<TbankReceiptItem>((line) => {
      const Amount = kop(Number(line.total));
      const Quantity = Number(line.quantity.count);
      const delivery = line.productId === 'delivery';
      return {
        Name: line.title.slice(0, 128),
        Price: Amount / Quantity,
        Quantity,
        Amount,
        Tax,
        PaymentMethod,
        PaymentObject: delivery ? 'service' : 'commodity',
        ...(FfdVersion === '1.2' && { MeasurementUnit: delivery ? '-' : 'шт' }),
      };
    })
    .filter((item) => item.Amount > 0);

  if (refundKop !== undefined) {
    if (order.refundedAmount) {
      items = selectItems(items, kop(order.total) - kop(order.refundedAmount));
    }
    items = selectItems(items, refundKop);
  }
  return {
    ...(order.email ? { Email: order.email } : { Phone: order.phone }),
    Taxation,
    FfdVersion,
    Items: items,
  };
}
