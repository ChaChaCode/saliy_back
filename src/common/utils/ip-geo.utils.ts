/**
 * Страна, город и провайдер по IP — для сообщений о входе в админку и для
 * `GET /geo` (страна, валюта и язык посетителя магазина).
 *
 * Раньше всё шло в ip-api.com. С 18.11.2026 прод-сервер до него не
 * достаёт: соединение с 208.95.112.1 не устанавливается, хотя с других
 * сетей сервис отвечает. Каждый вход в админку ждал обрыва ~10 секунд и
 * приходил с «Неизвестно, Неизвестно».
 *
 * Теперь — по очереди два сервиса, каждый не дольше `timeoutMs`:
 *   1. ipwho.is — названия по-русски и провайдер;
 *   2. ipinfo.io — запасной: страна кодом (название берём из Intl),
 *      провайдер из `org` без префикса «AS6697».
 */

export interface IpGeo {
  country: string | null;
  countryCode: string | null;
  city: string | null;
  isp: string | null;
}

type FetchFn = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  json: () => Promise<any>;
}>;

/**
 * IPv4 или IPv6 — только то, что можно безопасно подставить в URL.
 *
 * Адрес часто приходит из заголовков, которые клиент задаёт сам: без
 * проверки `x-real-ip: 1.1.1.1/../../batch?x=` менял бы путь запроса к
 * чужому сервису.
 */
export function isValidIp(ip: string | null | undefined): ip is string {
  if (!ip || ip.length > 45) return false;
  const ipv4 =
    /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
  const ipv6 = /^[0-9a-fA-F:]+$/;
  return ipv4.test(ip) || (ip.includes(':') && ipv6.test(ip));
}

/** Локальные и частные адреса — спрашивать о них внешний сервис бессмысленно */
export function isPrivateIp(ip: string): boolean {
  return (
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

function countryNameRu(code: string | null): string | null {
  if (!code) return null;
  try {
    return (
      new Intl.DisplayNames(['ru'], { type: 'region' }).of(
        code.toUpperCase(),
      ) ?? null
    );
  } catch {
    return null;
  }
}

async function fromIpwho(
  ip: string,
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<IpGeo | null> {
  const res = await fetchFn(
    `https://ipwho.is/${encodeURIComponent(ip)}?lang=ru&fields=success,country,country_code,city,connection`,
    { signal: AbortSignal.timeout(timeoutMs) },
  );
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.success) return null;
  return {
    country: data.country || null,
    countryCode: data.country_code
      ? String(data.country_code).toUpperCase()
      : null,
    city: data.city || null,
    isp: data.connection?.isp || data.connection?.org || null,
  };
}

async function fromIpinfo(
  ip: string,
  fetchFn: FetchFn,
  timeoutMs: number,
): Promise<IpGeo | null> {
  const res = await fetchFn(
    `https://ipinfo.io/${encodeURIComponent(ip)}/json`,
    { signal: AbortSignal.timeout(timeoutMs) },
  );
  if (!res.ok) return null;
  const data = await res.json();
  if (!data || data.bogon || !data.country) return null;
  const code = String(data.country).toUpperCase();
  return {
    country: countryNameRu(code),
    countryCode: code,
    city: data.city || null,
    isp:
      typeof data.org === 'string'
        ? data.org.replace(/^AS\d+\s+/, '') || null
        : null,
  };
}

/**
 * Геоданные по IP или `null`, если адрес не годится или оба сервиса
 * не ответили. Не бросает: вызывающему достаточно «не знаем».
 */
export async function lookupIpGeo(
  ip: string | null | undefined,
  options: {
    timeoutMs?: number;
    fetchFn?: FetchFn;
    onError?: (source: string, error: unknown) => void;
  } = {},
): Promise<IpGeo | null> {
  if (!isValidIp(ip) || isPrivateIp(ip)) return null;
  const timeoutMs = options.timeoutMs ?? 3000;
  const fetchFn = options.fetchFn ?? (fetch as unknown as FetchFn);

  for (const [source, lookup] of [
    ['ipwho.is', fromIpwho],
    ['ipinfo.io', fromIpinfo],
  ] as const) {
    try {
      const geo = await lookup(ip, fetchFn, timeoutMs);
      if (geo) return geo;
    } catch (error) {
      options.onError?.(source, error);
    }
  }
  return null;
}
