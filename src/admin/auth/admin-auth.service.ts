import { isPrivateIp, isValidIp, lookupIpGeo } from '../../common/utils/ip-geo.utils';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { SimpleCacheService } from '../../common/cache/simple-cache.service';
import { getAdminSecret } from '../../common/utils/jwt-secrets';
import * as crypto from 'crypto';
import { telegramApiBase } from '../../common/utils/telegram-api';
import {
  adminLoginKeyboard,
  ADMIN_LOGIN_CHAT_ID,
} from '../../common/utils/admin-login-telegram.util';
import {
  ADMIN_ACCESS_TTL_SECONDS,
  ADMIN_SESSION_WINDOW_MS,
  assertAdminTokenPayload,
  adminSessionId,
  touchAdminSession,
} from '../../common/utils/admin-session.util';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHANNEL_ID = ADMIN_LOGIN_CHAT_ID;
const LOGIN_REQUEST_TTL = 5 * 60 * 1000; // 5 минут
// Связь сервера с Telegram нестабильна (часть запросов обрывается), поэтому
// отправку повторяем с таймаутом на каждую попытку.
const TELEGRAM_SEND_ATTEMPTS = 4;
const TELEGRAM_ATTEMPT_TIMEOUT_MS = 5000;
const TELEGRAM_RETRY_DELAY_MS = 1000;

@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private cacheService: SimpleCacheService,
  ) {}

  /**
   * Запросить вход через Telegram
   */
  async requestLogin(ip: string, userAgent: string) {
    const blocked = await this.prisma.adminIpBlock.findUnique({
      where: { ip },
    });
    if (blocked)
      throw new ForbiddenException(
        'IP заблокирован. Обратитесь к администратору.',
      );
    const loginId = crypto.randomUUID();
    const verificationCode = this.generateVerificationCode();
    const expiresAt = new Date(Date.now() + LOGIN_REQUEST_TTL);

    // Сохраняем запрос в БД
    await this.prisma.adminLoginRequest.create({
      data: {
        loginId,
        verificationCode,
        ip,
        userAgent,
        expiresAt,
      },
    });

    // Отправляем сообщение в Telegram. Если не дошло — запрос удаляем и
    // сообщаем админке ошибку, иначе она бесконечно ждёт подтверждения.
    const sent = await this.sendLoginRequest(
      loginId,
      verificationCode,
      ip,
      userAgent,
    );
    if (!sent) {
      await this.prisma.adminLoginRequest
        .delete({ where: { loginId } })
        .catch(() => undefined);
      throw new ServiceUnavailableException(
        'Не удалось отправить запрос в Telegram. Попробуйте ещё раз.',
      );
    }

    this.logger.log(
      `Login request created: ${loginId.slice(0, 8)}… for IP ${ip}`,
    );

    return {
      loginId,
      expiresIn: 300, // 5 минут в секундах
      verificationCode,
    };
  }

  /**
   * Проверить статус входа (для polling)
   */
  async checkStatus(loginId: string) {
    const request = await this.prisma.adminLoginRequest.findUnique({
      where: { loginId },
    });

    if (!request || request.expiresAt < new Date()) {
      throw new UnauthorizedException('Запрос не найден или истёк');
    }

    if (request.approved && request.token) {
      return {
        approved: true,
        token: request.token,
      };
    }

    return { approved: false };
  }

  /**
   * Подтвердить вход через Telegram (автоматически создаёт админа если нужно)
   */
  async approveLoginByTelegram(
    loginId: string,
    telegramUserId: string,
    telegramUserName: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM admin_login_requests WHERE login_id = ${loginId} FOR UPDATE`;

      const request = await tx.adminLoginRequest.findUnique({
        where: { loginId },
      });

      if (!request) {
        throw new UnauthorizedException('Запрос не найден');
      }

      if (request.expiresAt < new Date()) {
        throw new UnauthorizedException('Запрос истёк');
      }

      // Находим или создаём админа по Telegram ID
      if (request.approved && request.token) {
        const payload = this.jwtService.verify(request.token, {
          secret: getAdminSecret(),
          algorithms: ['HS256'],
        });
        assertAdminTokenPayload(payload);
        const existing = await tx.admin.findUnique({
          where: { id: payload.sub },
        });
        if (!existing?.isActive)
          throw new UnauthorizedException('Administrator inactive');
        const session = await tx.adminSession.findUnique({
          where: { id: adminSessionId(payload, request.token) },
        });
        if (session?.revokedAt || (payload.sid && !session))
          throw new UnauthorizedException('Session ended');
        return { token: request.token, adminName: existing.name };
      }

      let admin = await tx.admin.findUnique({
        where: { telegramId: telegramUserId },
      });

      if (!admin) {
        // Создаём нового админа
        admin = await tx.admin.create({
          data: {
            telegramId: telegramUserId,
            name: telegramUserName,
            role: 'SUPER_ADMIN', // Первый вход = SUPER_ADMIN
            isActive: true,
          },
        });

        this.logger.log(
          `New admin created: ${admin.name} (Telegram ID: ${telegramUserId})`,
        );
      } else if (!admin.isActive) {
        throw new UnauthorizedException('Администратор деактивирован');
      }

      const session = await tx.adminSession.create({
        data: { adminId: admin.id },
      });
      // Генерируем токен
      const token = this.jwtService.sign(
        {
          sub: admin.id,
          type: 'admin',
          name: admin.name,
          role: admin.role,
          sid: session.id,
          sv: session.tokenVersion,
        },
        {
          secret: getAdminSecret(),
          expiresIn: '24h',
        },
      );

      // Обновляем запрос
      await tx.adminLoginRequest.update({
        where: { loginId },
        data: {
          approved: true,
          token,
        },
      });

      this.logger.log(
        `Login approved: ${loginId.slice(0, 8)}... for admin ${admin.name}`,
      );

      return { token, adminName: admin.name };
    });
  }

  async getLoginRequest(loginId: string) {
    return this.prisma.adminLoginRequest.findUnique({ where: { loginId } });
  }

  async blockIP(ip: string) {
    await this.prisma.adminIpBlock.upsert({
      where: { ip },
      create: { ip, reason: 'Заблокировано через Telegram' },
      update: { reason: 'Заблокировано через Telegram', blockedAt: new Date() },
    });
  }

  async unblockIP(ip: string) {
    await this.prisma.adminIpBlock.deleteMany({ where: { ip } });
  }

  async expireLoginRequest(loginId: string) {
    await this.prisma.adminLoginRequest.update({
      where: { loginId },
      data: { expiresAt: new Date(0) },
    });
  }

  /**
   * Отозвать токен
   */
  async revokeToken(token: string) {
    let payload: any;
    try {
      payload = this.jwtService.verify(token, {
        secret: getAdminSecret(),
        algorithms: ['HS256'],
        ignoreExpiration: true,
      });
      assertAdminTokenPayload(payload);
    } catch {
      return;
    }
    const admin = await this.prisma.admin.findUnique({
      where: { id: payload.sub },
    });
    if (!admin) return;
    const id = adminSessionId(payload, token);
    await this.prisma.adminSession.upsert({
      where: { id },
      create: { id, adminId: payload.sub, revokedAt: new Date() },
      update: { revokedAt: new Date() },
    });
    const revokedKey = `admin:revoked_token:${token}`;
    await this.cacheService.set(revokedKey, true, ADMIN_SESSION_WINDOW_MS);
    this.logger.log('Token revoked');
  }

  /**
   * Refresh токена
   */
  async refreshToken(oldToken: string) {
    let payload: any;
    try {
      payload = this.jwtService.verify(oldToken, {
        secret: getAdminSecret(),
        algorithms: ['HS256'],
        ignoreExpiration: true,
      });
      assertAdminTokenPayload(payload);
    } catch {
      throw new UnauthorizedException('Недействительный токен');
    }

    // Проверяем, не отозван ли токен
    const revokedKey = `admin:revoked_token:${oldToken}`;
    if (await this.cacheService.has(revokedKey)) {
      throw new UnauthorizedException('Токен отозван');
    }

    const admin = await this.prisma.admin.findUnique({
      where: { id: payload.sub },
    });

    if (!admin || !admin.isActive) {
      throw new UnauthorizedException(
        'Администратор не найден или деактивирован',
      );
    }

    const session = await touchAdminSession(
      this.prisma,
      payload,
      oldToken,
      true,
    );

    // Генерируем новый токен
    const newToken = this.jwtService.sign(
      {
        sub: admin.id,
        type: 'admin',
        name: admin.name,
        role: admin.role,
        sid: session.id,
        sv: session.version,
      },
      {
        secret: getAdminSecret(),
        expiresIn: '24h',
      },
    );

    return {
      token: newToken,
      expiresIn: ADMIN_ACCESS_TTL_SECONDS,
    };
  }

  /**
   * Генерировать 4-символьный код
   */
  private generateVerificationCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
  }

  /**
   * Отправить запрос входа в Telegram
   */
  private async sendLoginRequest(
    loginId: string,
    verificationCode: string,
    ip: string,
    userAgent: string,
  ): Promise<boolean> {
    if (!TELEGRAM_BOT_TOKEN) {
      this.logger.warn('TELEGRAM_BOT_TOKEN not set');
      return false;
    }

    const geo = await this.getGeoLocation(ip);
    const browserInfo = this.parseUserAgent(userAgent);
    const now = new Date().toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
    });

    // parse_mode: HTML, а не Markdown — geo-поля (isp вида JSC "TIMEWEB")
    // и UA содержат символы, ломающие Markdown-парсер, из-за чего Telegram
    // отвечал {"ok":false} и код входа не доставлялся. HTML безопаснее:
    // экранируем только < > & в каждом подставляемом значении.
    const e = (v: string) => this.escapeHtml(v);
    const message = `
🔐 <b>Запрос входа в админку</b>

🔑 <b>Код:</b> <code>${e(verificationCode)}</code>

📍 <b>IP:</b> <code>${e(ip)}</code>
🌍 <b>Локация:</b> ${e(geo.city)}, ${e(geo.country)}
🏢 <b>Провайдер:</b> ${e(geo.isp)}
🌐 <b>Браузер:</b> ${e(browserInfo)}
🕐 <b>Время (МСК):</b> ${e(now)}

⏱ Ссылка действительна 5 минут
    `.trim();

    for (let attempt = 1; attempt <= TELEGRAM_SEND_ATTEMPTS; attempt++) {
      try {
        const response = await fetch(
          `${telegramApiBase()}/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
          {
            method: 'POST',
            signal: AbortSignal.timeout(TELEGRAM_ATTEMPT_TIMEOUT_MS),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: TELEGRAM_CHANNEL_ID,
              text: message,
              parse_mode: 'HTML',
              reply_markup: adminLoginKeyboard(loginId, 'pending'),
            }),
          },
        );

        // Telegram отвечает HTTP 200 даже при ошибке API — fetch не бросает
        // исключение, поэтому проверяем тело ответа явно, иначе сбой немой.
        const result = (await response.json()) as {
          ok: boolean;
          description?: string;
        };
        if (!response.ok || !result.ok) {
          throw new Error(
            `Telegram API error: ${result.description || response.status}`,
          );
        }

        this.logger.log(
          `Login request sent to Telegram for ${ip} (попытка ${attempt})`,
        );
        return true;
      } catch (error) {
        this.logger.warn(
          `Telegram: попытка ${attempt}/${TELEGRAM_SEND_ATTEMPTS} не удалась: ${error.message}`,
        );
        if (attempt < TELEGRAM_SEND_ATTEMPTS)
          await new Promise((r) => setTimeout(r, TELEGRAM_RETRY_DELAY_MS));
      }
    }
    this.logger.error(
      `Failed to send login request for ${ip}: все попытки исчерпаны`,
    );
    return false;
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
   * Получить геолокацию по IP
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
    if (!userAgent) return 'Неизвестно';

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
}
