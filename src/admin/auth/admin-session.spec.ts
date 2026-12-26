import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import { AdminAuthService } from './admin-auth.service';
import { AdminAuthController } from './admin-auth.controller';
import { AdminGuard } from '../../common/guards/admin.guard';
import { ADMIN_SESSION_WINDOW_MS } from '../../common/utils/admin-session.util';

const SECRET = 'admin-session-test-secret-with-at-least-32-characters';
const day = 86400;

function setup() {
  const sessions = new Map<string, any>();
  const admin = { id: 'admin-1', isActive: true, name: 'Test', role: 'ADMIN' };
  const model = {
    create: jest.fn(async ({ data }) => {
      const row = {
        id: 'session-1',
        createdAt: new Date(),
        lastSeenAt: new Date(),
        revokedAt: null,
        tokenVersion: 0,
        rotatedAt: null,
        ...data,
      };
      sessions.set(row.id, row);
      return structuredClone(row);
    }),
    findUnique: jest.fn(async ({ where }) =>
      structuredClone(sessions.get(where.id) ?? null),
    ),
    upsert: jest.fn(async ({ where, create, update }) => {
      if (!sessions.has(where.id)) await model.create({ data: create });
      else Object.assign(sessions.get(where.id), update);
      return structuredClone(sessions.get(where.id));
    }),
    update: jest.fn(async ({ where, data }) => {
      const row = sessions.get(where.id);
      if (data.tokenVersion) row.tokenVersion += data.tokenVersion.increment;
      Object.assign(row, { ...data, tokenVersion: row.tokenVersion });
      return structuredClone(row);
    }),
  };
  const prisma: any = {
    adminIpBlock: { findUnique: jest.fn().mockResolvedValue(null) },
    admin: { findUnique: jest.fn(async () => structuredClone(admin)) },
    adminSession: model,
    adminLoginRequest: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ expiresAt: new Date(Date.now() + 300000) }),
      update: jest.fn().mockResolvedValue({}),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  let queue = Promise.resolve();
  prisma.$transaction = jest.fn((fn) => {
    const result = queue.then(() => fn(prisma));
    queue = result.catch(() => undefined);
    return result;
  });
  const cache: any = {
    has: jest.fn().mockResolvedValue(false),
    set: jest.fn(),
    get: jest.fn().mockResolvedValue(null),
    delete: jest.fn(),
  };
  const jwt = new JwtService();
  const service = new AdminAuthService(prisma, jwt, cache);
  const guard = new AdminGuard(prisma, jwt, cache);
  const recordFailure = jest
    .spyOn(guard as any, 'recordFailedAttempt')
    .mockResolvedValue(undefined);
  function token(extra: Record<string, unknown> = {}, secret = SECRET) {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      { sub: admin.id, type: 'admin', iat: now - 60, exp: now + day, ...extra },
      { secret, algorithm: 'HS256' },
    );
  }
  return {
    sessions,
    admin,
    prisma,
    cache,
    jwt,
    service,
    guard,
    recordFailure,
    token,
  };
}

describe('Persistent admin sessions', () => {
  beforeEach(() =>
    jest.replaceProperty(process, 'env', {
      ...process.env,
      JWT_ADMIN_SECRET: SECRET,
    }),
  );
  afterEach(() => jest.restoreAllMocks());

  it('adopts an expired signed legacy token within the weekly window', async () => {
    const t = setup();
    const now = Math.floor(Date.now() / 1000);
    const result = await t.service.refreshToken(
      t.token({ iat: now - 3 * day, exp: now - 2 * day }),
    );
    const payload = t.jwt.verify(result.token, { secret: SECRET });
    expect(payload).toMatchObject({ sub: 'admin-1', type: 'admin', sv: 1 });
    expect(payload.exp - payload.iat).toBe(day);
    expect(t.sessions.get(payload.sid).revokedAt).toBeNull();
  });

  it('rejects legacy tokens whose recovery window has expired', async () => {
    const t = setup();
    const now = Math.floor(Date.now() / 1000);
    await expect(
      t.service.refreshToken(
        t.token({ iat: now - 10 * day, exp: now - 9 * day }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('uses recent activity rather than token issuance for an existing session', async () => {
    const t = setup();
    await t.prisma.adminSession.create({
      data: {
        id: 'live',
        adminId: t.admin.id,
        lastSeenAt: new Date(Date.now() - 2 * day * 1000),
      },
    });
    const now = Math.floor(Date.now() / 1000);
    const result = await t.service.refreshToken(
      t.token({ sid: 'live', sv: 0, iat: now - 12 * day, exp: now - 11 * day }),
    );
    expect(t.jwt.verify(result.token, { secret: SECRET }).sid).toBe('live');
  });

  it('rejects inactive, missing or revoked sessions', async () => {
    for (const state of ['inactive', 'missing', 'revoked']) {
      const t = setup();
      if (state !== 'missing') {
        await t.prisma.adminSession.create({
          data: {
            id: 'test',
            adminId: t.admin.id,
            lastSeenAt: new Date(
              Date.now() - (state === 'inactive' ? 8 * day : 0) * 1000,
            ),
            revokedAt: state === 'revoked' ? new Date() : null,
          },
        });
      }
      await expect(
        t.service.refreshToken(t.token({ sid: 'test', sv: 0 })),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('verifies the signature and claims before any admin lookup', async () => {
    const t = setup();
    const noExpiry = t.jwt.sign(
      { sub: t.admin.id, type: 'admin' },
      { secret: SECRET },
    );
    const wrongAlgorithm = t.jwt.sign(
      {
        sub: t.admin.id,
        type: 'admin',
        exp: Math.floor(Date.now() / 1000) + day,
      },
      { secret: SECRET, algorithm: 'HS384' },
    );
    for (const bad of [
      t.token({}, 'wrong-secret-with-at-least-thirty-two-characters'),
      t.token({ type: 'user' }),
      noExpiry,
      wrongAlgorithm,
      'not-a-token',
    ]) {
      await expect(t.service.refreshToken(bad)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
    expect(t.prisma.admin.findUnique).not.toHaveBeenCalled();
  });

  it('does not turn a database outage into an authentication failure', async () => {
    const t = setup();
    const failure = new Error('Database unavailable');
    t.prisma.admin.findUnique.mockRejectedValue(failure);
    await expect(t.service.refreshToken(t.token())).rejects.toBe(failure);
  });

  it('rejects a deactivated administrator', async () => {
    const t = setup();
    t.admin.isActive = false;
    await expect(t.service.refreshToken(t.token())).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('coalesces concurrent refreshes into the same token generation', async () => {
    const t = setup();
    const old = t.token();
    const [a, b] = await Promise.all([
      t.service.refreshToken(old),
      t.service.refreshToken(old),
    ]);
    const first = t.jwt.verify(a.token, { secret: SECRET });
    const second = t.jwt.verify(b.token, { secret: SECRET });
    expect(first.sid).toBe(second.sid);
    expect(first.sv).toBe(1);
    expect(second.sv).toBe(1);
    expect(t.sessions.size).toBe(1);
  });

  it('rejects an old token generation after the concurrent-request grace', async () => {
    const t = setup();
    const old = t.token();
    const result = await t.service.refreshToken(old);
    const { sid } = t.jwt.verify(result.token, { secret: SECRET });
    t.sessions.get(sid).rotatedAt = new Date(Date.now() - 3 * 60 * 1000);
    await expect(t.service.refreshToken(old)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('does not rotate repeatedly while other tabs are finishing the same refresh batch', async () => {
    const t = setup();
    const original = t.token();
    const a = await t.service.refreshToken(original);
    const b = await t.service.refreshToken(a.token);
    const c = await t.service.refreshToken(original);
    expect(t.jwt.verify(b.token, { secret: SECRET }).sv).toBe(1);
    expect(t.jwt.verify(c.token, { secret: SECRET }).sv).toBe(1);
  });

  it('logout using the original token revokes all refreshed tokens durably', async () => {
    const t = setup();
    const original = t.token();
    const refreshed = await t.service.refreshToken(original);
    await t.service.revokeToken(original);
    const anotherProcess = new AdminAuthService(t.prisma, t.jwt, {
      has: async () => false,
    } as any);
    await expect(
      anotherProcess.refreshToken(refreshed.token),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      (t.guard as any).validateToken({ headers: {} }, refreshed.token),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('an expired access token still cannot access a protected API directly', async () => {
    const t = setup();
    const now = Math.floor(Date.now() / 1000);
    await expect(
      (t.guard as any).validateToken(
        { headers: {} },
        t.token({ iat: now - 2 * day, exp: now - day }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(t.recordFailure).not.toHaveBeenCalled();
  });

  it('does not count missing cookies as a brute-force attempt', async () => {
    const t = setup();
    const context: any = {
      switchToHttp: () => ({
        getRequest: () => ({ cookies: {}, headers: {}, ip: '127.0.0.1' }),
      }),
    };
    await expect(t.guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(t.recordFailure).not.toHaveBeenCalled();
  });

  it('sets a seven-day httpOnly cookie without exposing the token in the response', async () => {
    const t = setup();
    const controller = new AdminAuthController(t.service);
    const response: any = { cookie: jest.fn() };
    const result = await controller.refreshToken(
      { cookies: { adminToken: t.token() } } as any,
      response,
    );
    expect(result).toEqual({ success: true, expiresIn: day });
    expect(response.cookie).toHaveBeenCalledWith(
      'adminToken',
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        maxAge: ADMIN_SESSION_WINDOW_MS,
      }),
    );
  });

  it('does not create another session when the approval button is pressed twice', async () => {
    const t = setup();
    const token = t.token();
    t.prisma.adminLoginRequest.findUnique.mockResolvedValue({
      expiresAt: new Date(Date.now() + 300000),
      approved: true,
      token,
    });
    const result = await t.service.approveLoginByTelegram(
      'login-1',
      '123',
      'Test',
    );
    expect(result.token).toBe(token);
    expect(t.prisma.adminSession.create).not.toHaveBeenCalled();
  });

  it('rejects login and API access from a persistently blocked IP', async () => {
    const t = setup();
    t.prisma.adminIpBlock.findUnique.mockResolvedValue({
      ip: '127.0.0.1',
      blockedAt: new Date(),
      reason: 'Blocked',
    });
    await expect(
      t.service.requestLogin('127.0.0.1', 'test'),
    ).rejects.toMatchObject({ status: 403 });
    const context: any = {
      switchToHttp: () => ({
        getRequest: () => ({
          cookies: { adminToken: t.token() },
          headers: {},
          ip: '127.0.0.1',
        }),
      }),
    };
    await expect(t.guard.canActivate(context)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('creates a persistent session when Telegram approves a new login', async () => {
    const t = setup();
    const result = await t.service.approveLoginByTelegram(
      'login-1',
      '123',
      'Test',
    );
    const payload = t.jwt.verify(result.token, { secret: SECRET });
    expect(payload).toMatchObject({ sid: 'session-1', sv: 0, type: 'admin' });
    expect(t.sessions.get(payload.sid)).toMatchObject({
      adminId: t.admin.id,
      revokedAt: null,
    });
  });
});
