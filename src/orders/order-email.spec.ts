import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { CreateOrderDto } from './orders.dto';

describe('Почта в заказе', () => {
  it('сохраняется строчными и без пробелов — как в аккаунте покупателя', () => {
    const dto = plainToInstance(CreateOrderDto, {
      email: '  Shurmelev1984@Gmail.com ',
    });
    expect(dto.email).toBe('shurmelev1984@gmail.com');
  });
});
