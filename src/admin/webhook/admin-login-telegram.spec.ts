import { UnauthorizedException } from '@nestjs/common';
import {
  adminLoginKeyboard,
  ADMIN_LOGIN_CHAT_ID,
} from '../../common/utils/admin-login-telegram.util';

const previousToken = process.env.TELEGRAM_BOT_TOKEN;
process.env.TELEGRAM_BOT_TOKEN = 'telegram-test-token';
const { TelegramWebhookController } = require('./telegram-webhook.controller');
const { AdminAuthService } = require('../auth/admin-auth.service');
const loginId = 'c0d95ef2-202e-4e51-9de7-10898aba9969';

function setup() {
  const request = {
    ip: '2001:db8::123',
    expiresAt: new Date(Date.now() + 300000),
    approved: false,
    token: 'signed-token',
  };
  const auth = {
    getLoginRequest: jest.fn().mockResolvedValue(request),
    approveLoginByTelegram: jest.fn().mockResolvedValue({ adminName: 'Moxy' }),
    blockIP: jest.fn(),
    unblockIP: jest.fn(),
    expireLoginRequest: jest.fn(),
    revokeToken: jest.fn(),
  };
  const cache = { delete: jest.fn() };
  const controller = new TelegramWebhookController(auth, cache, {});
  const callback = {
    id: 'callback-id',
    data: `admin_login:${loginId}`,
    from: { id: 123, first_name: 'Moxy' },
    message: { message_id: 7, chat: { id: Number(ADMIN_LOGIN_CHAT_ID) } },
  };
  return { request, auth, cache, controller, callback };
}

describe('Telegram admin login matches ViceSeason', () => {
  let send: jest.SpyInstance;
  beforeEach(() => {
    send = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({
        ok: true,
        json: async () => ({ ok: true }),
      } as Response);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previousToken;
  });

  it('uses the same green confirm row and red block row for the request', () => {
    expect(adminLoginKeyboard(loginId, 'pending').inline_keyboard).toEqual([
      [
        {
          text: 'Подтвердить',
          callback_data: `admin_login:${loginId}`,
          style: 'success',
        },
      ],
      [
        {
          text: 'Блок IP',
          callback_data: `admin_login_block:${loginId}`,
          style: 'danger',
        },
      ],
    ]);
  });

  it('sends the same visible message fields with safe HTML escaping', async () => {
    const service = new AdminAuthService({}, {}, {});
    jest
      .spyOn(service, 'getGeoLocation')
      .mockResolvedValue({
        city: 'Москва',
        country: 'Россия',
        isp: 'JSC <ISP>',
      });
    expect(
      await service.sendLoginRequest(
        loginId,
        'ABCD',
        '2001:db8::123',
        'Chrome/142',
      ),
    ).toBe(true);
    const body = JSON.parse(send.mock.calls[0][1].body as string);
    expect(body.text).toContain('🔐 <b>Запрос входа в админку</b>');
    expect(body.text).toContain('🔑 <b>Код:</b> <code>ABCD</code>');
    expect(body.text).toContain('JSC &lt;ISP&gt;');
    expect(body.text).toContain('⏱ Ссылка действительна 5 минут');
    expect(body.reply_markup).toEqual(adminLoginKeyboard(loginId, 'pending'));
  });

  it('preserves the original message and replaces only the keyboard after approval', async () => {
    const t = setup();
    await t.controller.handleLoginCallback(t.callback);
    const edit = send.mock.calls.find((call) =>
      String(call[0]).endsWith('/editMessageReplyMarkup'),
    )!;
    const body = JSON.parse(edit[1].body as string);
    expect(body.text).toBeUndefined();
    expect(body.reply_markup).toEqual(
      adminLoginKeyboard(loginId, 'approved', 'Moxy'),
    );
    expect(
      body.reply_markup.inline_keyboard[1].map((button: any) => button.text),
    ).toEqual(['Блок IP', 'Отозвать']);
    const answer = JSON.parse(
      send.mock.calls.find((call) =>
        String(call[0]).endsWith('/answerCallbackQuery'),
      )![1].body as string,
    );
    expect(answer.text).toBe('Вход подтверждён как Moxy');
  });

  it('blocks the stored IPv6 address and expires an unapproved request', async () => {
    const t = setup();
    t.callback.data = `admin_login_block:${loginId}`;
    await t.controller.handleLoginCallback(t.callback);
    expect(t.auth.blockIP).toHaveBeenCalledWith('2001:db8::123');
    expect(t.auth.expireLoginRequest).toHaveBeenCalledWith(loginId);
    expect(
      JSON.parse(send.mock.calls[0][1].body as string).reply_markup,
    ).toEqual(adminLoginKeyboard(loginId, 'blocked', 'Moxy'));
  });

  it('unblocks and clears old temporary/permanent cache entries', async () => {
    const t = setup();
    t.callback.data = `admin_login_unblock:${loginId}`;
    await t.controller.handleLoginCallback(t.callback);
    expect(t.auth.unblockIP).toHaveBeenCalledWith(t.request.ip);
    expect(t.cache.delete).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(send.mock.calls[0][1].body as string).reply_markup,
    ).toEqual(adminLoginKeyboard(loginId, 'unblocked', 'Moxy'));
  });

  it('revokes the login session and shows the actor in blue', async () => {
    const t = setup();
    t.callback.data = `admin_login_revoke:${loginId}`;
    await t.controller.handleLoginCallback(t.callback);
    expect(t.auth.revokeToken).toHaveBeenCalledWith('signed-token');
    expect(
      JSON.parse(send.mock.calls[0][1].body as string).reply_markup,
    ).toEqual(adminLoginKeyboard(loginId, 'revoked', 'Moxy'));
  });

  it('shows the same expired state when approval expires', async () => {
    const t = setup();
    t.request.expiresAt = new Date(0);
    t.auth.approveLoginByTelegram.mockRejectedValue(
      new UnauthorizedException(),
    );
    await t.controller.handleLoginCallback(t.callback);
    expect(
      JSON.parse(send.mock.calls[0][1].body as string).reply_markup,
    ).toEqual(adminLoginKeyboard(loginId, 'expired'));
  });

  it('does not approve forwarded buttons in another chat', async () => {
    const t = setup();
    t.callback.message.chat.id = 42;
    await t.controller.handleLoginCallback(t.callback);
    expect(t.auth.getLoginRequest).not.toHaveBeenCalled();
    expect(t.auth.approveLoginByTelegram).not.toHaveBeenCalled();
  });

  it('all callback payloads fit Telegram limits even for IPv6 requests', () => {
    for (const state of [
      'pending',
      'approved',
      'blocked',
      'unblocked',
      'revoked',
      'expired',
    ] as const) {
      for (const row of adminLoginKeyboard(loginId, state).inline_keyboard) {
        for (const button of row)
          expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(
            64,
          );
      }
    }
  });
});
