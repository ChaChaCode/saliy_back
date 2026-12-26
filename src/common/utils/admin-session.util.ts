import { UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import type { PrismaService } from '../../prisma/prisma.service';

export const ADMIN_ACCESS_TTL_SECONDS = 24 * 60 * 60;
export const ADMIN_SESSION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const ROTATION_GRACE_MS = 2 * 60 * 1000;

export interface AdminTokenPayload {
  sub: string;
  type: 'admin';
  exp: number;
  iat: number;
  sid?: string;
  sv?: number;
}

export function assertAdminTokenPayload(
  payload: any,
): asserts payload is AdminTokenPayload {
  if (
    !payload ||
    payload.type !== 'admin' ||
    typeof payload.sub !== 'string' ||
    !payload.sub ||
    !Number.isSafeInteger(payload.exp) ||
    !Number.isSafeInteger(payload.iat) ||
    payload.exp < payload.iat ||
    payload.iat * 1000 > Date.now() + 30000 ||
    (payload.sid !== undefined &&
      (typeof payload.sid !== 'string' ||
        !payload.sid ||
        payload.sid.length > 128)) ||
    (payload.sv !== undefined &&
      (!Number.isSafeInteger(payload.sv) || payload.sv < 0))
  )
    throw new UnauthorizedException('Недействительный токен администратора');
}

export function adminSessionId(
  payload: AdminTokenPayload,
  token: string,
): string {
  // Existing cookies are adopted without requiring another Telegram login.
  return payload.sid ?? createHash('sha256').update(token).digest('hex');
}

/** No network calls inside this transaction; serializes activity, refresh and logout. */
export async function touchAdminSession(
  prisma: PrismaService,
  payload: AdminTokenPayload,
  token: string,
  forceTouch = false,
): Promise<{ id: string; version: number }> {
  const id = adminSessionId(payload, token);
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    if (!payload.sid) {
      await tx.adminSession.upsert({
        where: { id },
        create: {
          id,
          adminId: payload.sub,
          lastSeenAt: new Date(Math.min(now.getTime(), payload.exp * 1000)),
        },
        update: {},
      });
    }
    await tx.$queryRaw`SELECT id FROM admin_sessions WHERE id = ${id} FOR UPDATE`;
    const session = await tx.adminSession.findUnique({ where: { id } });
    if (
      !session ||
      session.adminId !== payload.sub ||
      session.revokedAt ||
      session.lastSeenAt.getTime() < now.getTime() - ADMIN_SESSION_WINDOW_MS
    )
      throw new UnauthorizedException(
        'Сессия завершена или вы не заходили больше недели. Войдите заново',
      );
    const version = payload.sv ?? 0;
    const previousVersion =
      version === session.tokenVersion - 1 &&
      session.rotatedAt &&
      now.getTime() - session.rotatedAt.getTime() <= ROTATION_GRACE_MS;
    if (version !== session.tokenVersion && !previousVersion) {
      throw new UnauthorizedException(
        'Токен был заменён при обновлении сессии',
      );
    }
    // Concurrent tabs get the same generation. An old token cannot refresh
    // indefinitely; only the immediately previous generation has a short grace.
    const rotate =
      forceTouch &&
      version === session.tokenVersion &&
      (!session.rotatedAt ||
        now.getTime() - session.rotatedAt.getTime() > ROTATION_GRACE_MS);
    if (forceTouch || now.getTime() - session.lastSeenAt.getTime() >= 60000) {
      await tx.adminSession.update({
        where: { id },
        data: {
          lastSeenAt: now,
          ...(rotate ? { tokenVersion: { increment: 1 }, rotatedAt: now } : {}),
        },
      });
    }
    return { id, version: session.tokenVersion + (rotate ? 1 : 0) };
  });
}
