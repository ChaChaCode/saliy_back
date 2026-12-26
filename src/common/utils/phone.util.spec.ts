import { BadRequestException } from '@nestjs/common';
import { normalizePhoneE164, requirePhoneE164 } from './phone.util';

describe('E.164 phone normalization', () => {
  it.each([
    ['89260900926', '+79260900926'],
    ['9260900926', '+79260900926'],
    ['7 (913) 289-79-91', '+79132897991'],
    ['+7 (913) 289-79-91', '+79132897991'],
    ['+375 29 258-38-72', '+375292583872'],
    ['375292583872', '+375292583872'],
    ['+49 15568630309', '+4915568630309'],
    ['0049 15568630309', '+4915568630309'],
    ['+998 87 943 11 25', '+998879431125'],
    ['+1 (213) 373-4253', '+12133734253'],
  ])('normalizes %s and remains idempotent', (input, expected) => {
    expect(requirePhoneE164(input)).toBe(expected);
    expect(requirePhoneE164(expected)).toBe(expected);
  });
  it.each(['768689898', '01063350119', '+7999123456789012', '84951234567', '+7+9132897991', 'Call +79132897991', '+79132897991 доб. 123', '', null])('does not fabricate missing/ambiguous data for %s', input => {
    expect(normalizePhoneE164(input).number).toBeNull();
    expect(() => requirePhoneE164(input)).toThrow(BadRequestException);
  });
});
