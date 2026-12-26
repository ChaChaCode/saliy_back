import { BadRequestException } from '@nestjs/common';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

export interface PhoneNormalization {
  number: string | null;
  reason: string;
}

/** Do not infer a telephone's country from its delivery address. */
export function normalizePhoneE164(input: unknown): PhoneNormalization {
  if (typeof input !== 'string' || !input.trim()) return { number: null, reason: 'Номер не указан' };
  let value = input.normalize('NFKC').trim().replace(/[–—]/g, '-');
  if (!/^[+\d\s().-]+$/u.test(value)) return { number: null, reason: 'Укажите один номер без добавочного и постороннего текста' };
  if (value.startsWith('00')) value = '+' + value.slice(2);
  if ((value.match(/\+/g) || []).length > 1 || (value.includes('+') && !value.startsWith('+'))) {
    return { number: null, reason: 'Знак + допускается только один раз в начале номера' };
  }
  const digits = value.replace(/\D/g, '');
  if (digits.length > 15) return { number: null, reason: 'В E.164 допускается не более 15 цифр' };
  const candidates = new Set<string>();
  const add = (text: string, defaultCountry?: 'RU') => {
    const phone = parsePhoneNumberFromString(text, { defaultCountry, extract: false });
    if (phone?.isValid() && !phone.ext && /^\+[1-9]\d{1,14}$/.test(phone.number)) candidates.add(phone.number);
  };
  if (value.startsWith('+')) {
    add(value);
  } else {
    // The shop's domestic input uses Russia's national 8/10-digit notation.
    add(value, 'RU');
    // Also recognize complete international numbers entered without '+'.
    if (!digits.startsWith('0')) add('+' + digits);
  }
  if (candidates.size === 1) return { number: [...candidates][0], reason: '' };
  if (candidates.size > 1) return { number: null, reason: 'Неоднозначный номер: укажите + и код страны' };
  return { number: null, reason: 'Неполный или некорректный номер: укажите + и код страны' };
}

export function requirePhoneE164(input: unknown): string {
  const result = normalizePhoneE164(input);
  if (!result.number) throw new BadRequestException(`Телефон: ${result.reason}`);
  return result.number;
}
