import {
  Controller,
  Post,
  Get,
  Param,
  Req,
  Res,
  UseGuards,
  HttpCode,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AdminAuthService } from './admin-auth.service';
import { AdminGuard } from '../../common/guards/admin.guard';
import { authCookieOptions } from '../../common/utils/cookie.util';
import { ADMIN_SESSION_WINDOW_MS } from '../../common/utils/admin-session.util';

const ADMIN_COOKIE_NAME = 'adminToken';
const ADMIN_COOKIE_MAX_AGE = ADMIN_SESSION_WINDOW_MS;

@Controller('admin/auth')
export class AdminAuthController {
  constructor(private adminAuthService: AdminAuthService) {}

  /**
   * Запросить вход через Telegram
   * POST /admin/auth/request-login
   * Rate limit: 5 запросов в 10 минут
   */
  @Post('request-login')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60000 } }) // 5 запросов в минуту
  async requestLogin(@Req() request: Request) {
    const ip = this.getClientIP(request);
    const userAgent = request.headers['user-agent'] || '';

    return this.adminAuthService.requestLogin(ip, userAgent);
  }

  /**
   * Проверить статус входа (для polling)
   * GET /admin/auth/check-status/:loginId
   *
   * Когда вход подтверждён — ставит httpOnly cookie и НЕ возвращает токен в body.
   */
  @Get('check-status/:loginId')
  async checkStatus(
    @Param('loginId') loginId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.adminAuthService.checkStatus(loginId);

    if (result.approved && result.token) {
      this.setAdminCookie(res, result.token);
      return { approved: true };
    }

    return { approved: false };
  }

  /**
   * Обновить токен
   * POST /admin/auth/refresh
   * Требует авторизацию
   */
  @Post('refresh')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async refreshToken(
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = this.extractToken(request);
    const result = await this.adminAuthService.refreshToken(token);
    this.setAdminCookie(res, result.token);
    return { success: true, expiresIn: result.expiresIn };
  }

  /**
   * Выход (очистить cookie и отозвать токен)
   * POST /admin/auth/logout
   */
  @Post('logout')
  @HttpCode(200)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = this.extractToken(request);
    if (token) {
      await this.adminAuthService.revokeToken(token);
    }
    res.clearCookie(ADMIN_COOKIE_NAME, authCookieOptions());
    return { success: true };
  }

  /**
   * Поставить админский httpOnly cookie.
   * SameSite управляется через COOKIE_SAMESITE (см. cookie.util).
   */
  private setAdminCookie(res: Response, token: string) {
    res.cookie(ADMIN_COOKIE_NAME, token, {
      ...authCookieOptions(),
      maxAge: ADMIN_COOKIE_MAX_AGE,
    });
  }

  /**
   * Извлечь токен из httpOnly cookie (заголовок Authorization не принимается)
   */
  private extractToken(request: any): string {
    return request.cookies?.adminToken || '';
  }

  /**
   * Получить IP клиента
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
}
