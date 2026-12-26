import { isPrivateIp, isValidIp, lookupIpGeo } from '../utils/ip-geo.utils';
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { SimpleCacheService } from '../cache/simple-cache.service';
import { PrismaService } from '../../prisma/prisma.service';
import { getAdminSecret } from '../utils/jwt-secrets';
import { telegramApiBase, TELEGRAM_TIMEOUT_MS } from '../utils/telegram-api';
import {
  assertAdminTokenPayload,
  touchAdminSession,
} from '../utils/admin-session.util';

interface FailedAttempt {
  count: number;
  blockedUntil: number | null;
}

const MAX_FAILED_ATTEMPTS = 10;
const BLOCK_DURATION_MS = 15 * 60 * 1000; // 15 минут
const TELEGRAM_SECRET_CHANNEL_ID = '-1003644248789';

// Cache ключи
const FAILED_ATTEMPTS_PREFIX = 'admin:failed_attempts:';
const REVOKED_TOKEN_PREFIX = 'admin:revoked_token:';

@Injectable()
export class AdminGuard implements CanActivate {
  private readonly logger = new Logger(AdminGuard.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private cacheService: SimpleCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const ip = this.getClientIP(request);

    // Токен только из httpOnly cookie, заголовок Authorization не принимается.
    const cookieToken = request.cookies?.adminToken;

    // Проверяем постоянную блокировку
    const dbBlock = await this.checkDatabaseBlock(ip);
    if (dbBlock.blocked) {
      this.logger.warn(`Permanently blocked IP ${ip} attempted access`);
      throw new HttpException(
        {
          message: 'IP заблокирован. Обратитесь к администратору.',
          error: 'IP Blocked',
          statusCode: HttpStatus.FORBIDDEN,
          blockedAt: dbBlock.blockedAt,
          reason: dbBlock.reason,
        },
        HttpStatus.FORBIDDEN,
      );
    }

    // Проверяем временную блокировку
    const tempBlock = await this.checkTempBlock(ip);
    if (tempBlock.blocked) {
      this.logger.warn(
        `Temp blocked IP ${ip} attempted access. Unblock in ${tempBlock.remainingSeconds}s`,
      );
      throw new HttpException(
        {
          message: 'Слишком много неудачных попыток. Попробуйте позже.',
          error: 'Too Many Failed Attempts',
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          retryAfter: tempBlock.remainingSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Извлекаем токен
    const token: string | null = cookieToken || null;

    if (!token) {
      throw new UnauthorizedException('Требуется авторизация');
    }

    const result = await this.validateToken(request, token);
    if (result) {
      await this.clearFailedAttempts(ip);
    }
    return result;
  }

  /**
   * Проверка JWT токена из cookie
   */
  private async validateToken(request: any, token: string): Promise<boolean> {
    try {
      // Проверяем, не отозван ли токен
      const revokedKey = `${REVOKED_TOKEN_PREFIX}${token}`;
      if (await this.cacheService.has(revokedKey)) {
        this.logger.warn('Attempt to use revoked token');
        throw new UnauthorizedException('Токен был отозван');
      }

      const payload = this.jwtService.verify(token, {
        secret: getAdminSecret(),
        algorithms: ['HS256'],
      });
      assertAdminTokenPayload(payload);

      // Проверяем что это админский токен
      if (payload.type !== 'admin') {
        throw new UnauthorizedException('Недействительный тип токена');
      }

      const admin = await this.prisma.admin.findUnique({
        where: { id: payload.sub },
      });

      if (!admin || !admin.isActive) {
        throw new UnauthorizedException(
          'Администратор не найден или неактивен',
        );
      }

      await touchAdminSession(this.prisma, payload, token);

      request.admin = {
        id: admin.id,
        name: admin.name,
        role: admin.role,
      };

      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      if (
        ['TokenExpiredError', 'JsonWebTokenError', 'NotBeforeError'].includes(
          error?.name,
        )
      ) {
        if (error.name === 'JsonWebTokenError') {
          await this.recordFailedAttempt(
            this.getClientIP(request),
            request.headers['user-agent'] || '',
          );
        }
        throw new UnauthorizedException('Недействительный или истёкший токен');
      }
      throw error;
    }
  }

  /**
   * Получение IP клиента
   */
  private getClientIP(request: any): string {
    return (
      request.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      request.headers['x-real-ip'] ||
      request.ip ||
      request.connection?.remoteAddress ||
      'unknown'
    );
  }

  /**
   * Проверка постоянной блокировки (через Cache)
   */
  private async checkDatabaseBlock(
    ip: string,
  ): Promise<{ blocked: boolean; blockedAt?: Date; reason?: string }> {
    const persistent = await this.prisma.adminIpBlock.findUnique({
      where: { ip },
    });
    if (persistent)
      return {
        blocked: true,
        blockedAt: persistent.blockedAt,
        reason: persistent.reason ?? undefined,
      };
    const blockKey = `admin:permanent_block:${ip}`;
    const blockData = await this.cacheService.get<{
      blockedAt: string;
      reason: string;
    }>(blockKey);

    if (blockData) {
      return {
        blocked: true,
        blockedAt: new Date(blockData.blockedAt),
        reason: blockData.reason || 'Заблокировано администратором',
      };
    }

    return { blocked: false };
  }

  /**
   * Проверка временной блокировки
   */
  private async checkTempBlock(ip: string): Promise<{
    blocked: boolean;
    remainingSeconds: number;
  }> {
    const attemptKey = `${FAILED_ATTEMPTS_PREFIX}${ip}`;
    const attempt = await this.cacheService.get<FailedAttempt>(attemptKey);

    if (!attempt || !attempt.blockedUntil) {
      return { blocked: false, remainingSeconds: 0 };
    }

    const now = Date.now();
    if (now < attempt.blockedUntil) {
      return {
        blocked: true,
        remainingSeconds: Math.ceil((attempt.blockedUntil - now) / 1000),
      };
    }

    // Блокировка истекла - очищаем
    await this.cacheService.delete(attemptKey);
    return { blocked: false, remainingSeconds: 0 };
  }

  /**
   * Записать неудачную попытку
   */
  private async recordFailedAttempt(
    ip: string,
    userAgent?: string,
  ): Promise<void> {
    const attemptKey = `${FAILED_ATTEMPTS_PREFIX}${ip}`;
    const existing = await this.cacheService.get<FailedAttempt>(attemptKey);
    const attempt = existing || { count: 0, blockedUntil: null };
    attempt.count++;

    if (attempt.count >= MAX_FAILED_ATTEMPTS) {
      attempt.blockedUntil = Date.now() + BLOCK_DURATION_MS;
      this.logger.warn(
        `IP ${ip} blocked for 15 minutes after ${attempt.count} failed attempts`,
      );

      // Отправляем уведомление в Telegram
      this.sendBruteforceAlert(ip, userAgent, attempt.count);
    }

    await this.cacheService.set(attemptKey, attempt, BLOCK_DURATION_MS);
    this.logger.debug(
      `Failed attempt ${attempt.count}/${MAX_FAILED_ATTEMPTS} from IP ${ip}`,
    );
  }

  /**
   * Отправляет уведомление о брутфорсе в Telegram
   */
  private async sendBruteforceAlert(
    ip: string,
    userAgent?: string,
    attempts?: number,
  ): Promise<void> {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;

    if (!botToken) {
      this.logger.warn('TELEGRAM_BOT_TOKEN not set, skipping bruteforce alert');
      return;
    }

    const geo = await this.getGeoLocation(ip);
    const now = new Date().toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
    });
    const browserInfo = userAgent
      ? this.parseUserAgent(userAgent)
      : 'Неизвестно';

    // parse_mode: HTML с экранированием — geo-поля (isp вида JSC "TIMEWEB")
    // содержат символы, ломающие Markdown, из-за чего Telegram отвечал
    // {"ok":false} и алерт о брутфорсе молча не доставлялся.
    const e = (v: string) => this.escapeHtml(v);
    const message = `
⚠️ <b>Подозрительная активность</b>

🚨 <b>Попытка брутфорса админки!</b>

📍 <b>IP:</b> <code>${e(ip)}</code>
🌍 <b>Локация:</b> ${e(geo.city)}, ${e(geo.country)}
🏢 <b>Провайдер:</b> ${e(geo.isp)}
🌐 <b>Браузер:</b> ${e(browserInfo)}
🔢 <b>Попыток:</b> ${e(String(attempts || MAX_FAILED_ATTEMPTS))}
🕐 <b>Время (МСК):</b> ${e(now)}

⏱ IP временно заблокирован на 15 минут
    `.trim();

    try {
      const response = await fetch(
        `${telegramApiBase()}/bot${botToken}/sendMessage`,
        {
          signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: TELEGRAM_SECRET_CHANNEL_ID,
            text: message,
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: '🔓 Разблокировать',
                    callback_data: `admin_unblock:${ip}`,
                  },
                  {
                    text: '🚫 Заблокировать навсегда',
                    callback_data: `admin_block_bruteforce:${ip}`,
                  },
                ],
              ],
            },
          }),
        },
      );

      // Telegram отдаёт HTTP 200 и при ошибке API — проверяем тело явно.
      const result = (await response.json()) as {
        ok: boolean;
        description?: string;
      };
      if (!response.ok || !result.ok) {
        throw new Error(
          `Telegram API error: ${result.description || response.status}`,
        );
      }
    } catch (error) {
      this.logger.error(`Failed to send bruteforce alert: ${error.message}`);
    }
  }

  /**
   * Экранирует символы, значимые для parse_mode: HTML в Telegram.
   */
  private escapeHtml(value: string): string {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Получает геолокацию по IP
   */
  private async getGeoLocation(
    ip: string,
  ): Promise<{ country: string; city: string; isp: string }> {
    const clean = ip?.startsWith('::ffff:') ? ip.slice(7) : ip;
    if (isValidIp(clean) && isPrivateIp(clean)) {
      return { country: 'Local', city: 'Local', isp: 'Local Network' };
    }

    // ipwho.is → ipinfo.io (lookupIpGeo): ip-api.com с прода недоступен
    // с 18.11.2026, и каждый вход ждал обрыва ~10 секунд.
    const geo = await lookupIpGeo(clean, {
      onError: (source, error) =>
        this.logger.warn(
          `Failed to get geolocation for IP ${clean} (${source}): ${(error instanceof Error ? error.message : String(error))}`,
        ),
    });
    return {
      country: geo?.country || 'Неизвестно',
      city: geo?.city || 'Неизвестно',
      isp: geo?.isp || 'Неизвестно',
    };
  }

  /**
   * Парсит User-Agent
   */
  private parseUserAgent(userAgent: string): string {
    if (userAgent.includes('Chrome')) {
      const match = userAgent.match(/Chrome\/(\d+)/);
      return `Chrome ${match?.[1] || ''}`;
    }
    if (userAgent.includes('Firefox')) {
      const match = userAgent.match(/Firefox\/(\d+)/);
      return `Firefox ${match?.[1] || ''}`;
    }
    if (userAgent.includes('Safari') && !userAgent.includes('Chrome')) {
      return 'Safari';
    }
    if (userAgent.includes('Edge')) {
      return 'Edge';
    }
    return userAgent.slice(0, 50);
  }

  /**
   * Очистить счётчик неудачных попыток
   */
  private async clearFailedAttempts(ip: string): Promise<void> {
    const attemptKey = `${FAILED_ATTEMPTS_PREFIX}${ip}`;
    if (await this.cacheService.has(attemptKey)) {
      await this.cacheService.delete(attemptKey);
      this.logger.debug(`Cleared failed attempts for IP ${ip}`);
    }
  }
}
