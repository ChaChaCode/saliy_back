/**
 * Геолокация по IP (3.115.1): ip-api.com с прода недоступен с 18.11.2026 —
 * вход в админку приходил с «Неизвестно, Неизвестно» и ждал ~10 секунд.
 * Теперь ipwho.is, запасной — ipinfo.io.
 */
import { isPrivateIp, isValidIp, lookupIpGeo } from './ip-geo.utils';

const IPWHO = {
  success: true,
  country: 'Беларусь',
  country_code: 'BY',
  city: 'Минск',
  connection: {
    isp: 'Republican Unitary Telecommunication Enterprise Beltelecom',
  },
};
const IPINFO = {
  ip: '37.212.54.253',
  city: 'Lida',
  country: 'BY',
  org: 'AS6697 Republican Unitary Telecommunication Enterprise Beltelecom',
};

function fetchMock(responses: Record<string, unknown | Error>) {
  const calls: string[] = [];
  const fn = async (url: string) => {
    calls.push(url);
    const key = Object.keys(responses).find(k => url.includes(k));
    const r = key ? responses[key] : new Error('no route');
    if (r instanceof Error) throw r;
    return { ok: true, json: async () => r };
  };
  return { fn, calls };
}

describe('lookupIpGeo', () => {
  it('ipwho.is отвечает — берём его, по-русски и с провайдером', async () => {
    const { fn, calls } = fetchMock({ 'ipwho.is': IPWHO });
    const geo = await lookupIpGeo('37.212.54.253', { fetchFn: fn });
    expect(geo).toEqual({
      country: 'Беларусь',
      countryCode: 'BY',
      city: 'Минск',
      isp: 'Republican Unitary Telecommunication Enterprise Beltelecom',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('https://ipwho.is/37.212.54.253');
  });

  it('ipwho.is недоступен — ipinfo.io, страна по-русски, без «AS6697»', async () => {
    const errors: string[] = [];
    const { fn } = fetchMock({
      'ipwho.is': new Error('fetch failed'),
      'ipinfo.io': IPINFO,
    });
    const geo = await lookupIpGeo('37.212.54.253', {
      fetchFn: fn,
      onError: source => errors.push(source),
    });
    expect(geo).toEqual({
      country: 'Беларусь',
      countryCode: 'BY',
      city: 'Lida',
      isp: 'Republican Unitary Telecommunication Enterprise Beltelecom',
    });
    expect(errors).toEqual(['ipwho.is']);
  });

  it('ipwho.is ответил неудачей — тоже идём в запасной', async () => {
    const { fn } = fetchMock({
      'ipwho.is': { success: false, message: 'Reserved range' },
      'ipinfo.io': IPINFO,
    });
    const geo = await lookupIpGeo('37.212.54.253', { fetchFn: fn });
    expect(geo?.city).toBe('Lida');
  });

  it('оба недоступны — null, без исключения', async () => {
    const { fn } = fetchMock({
      'ipwho.is': new Error('timeout'),
      'ipinfo.io': new Error('timeout'),
    });
    await expect(
      lookupIpGeo('37.212.54.253', { fetchFn: fn }),
    ).resolves.toBeNull();
  });

  it('частный и кривой адрес во внешний сервис не уходит', async () => {
    const { fn, calls } = fetchMock({ 'ipwho.is': IPWHO });
    expect(await lookupIpGeo('192.168.1.5', { fetchFn: fn })).toBeNull();
    expect(await lookupIpGeo('1.1.1.1/../../x', { fetchFn: fn })).toBeNull();
    expect(await lookupIpGeo('', { fetchFn: fn })).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('isValidIp / isPrivateIp', () => {
  it('IPv4 и IPv6 — да, мусор — нет', () => {
    expect(isValidIp('37.212.54.253')).toBe(true);
    expect(isValidIp('2a00:1450:4010::8a')).toBe(true);
    expect(isValidIp('1.1.1.1/../../batch')).toBe(false);
    expect(isValidIp('999.1.1.1')).toBe(false);
  });

  it('частные диапазоны', () => {
    expect(isPrivateIp('10.0.0.1')).toBe(true);
    expect(isPrivateIp('172.16.0.1')).toBe(true);
    expect(isPrivateIp('172.32.0.1')).toBe(false);
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('37.212.54.253')).toBe(false);
  });
});
