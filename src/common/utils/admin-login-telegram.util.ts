export interface AdminLoginButton {
  text: string;
  callback_data: string;
  style?: 'success' | 'danger' | 'primary';
}
export const ADMIN_LOGIN_CHAT_ID = '-1003644248789';

/** Same visible keyboards as ViceSeason; IDs stay short enough for Telegram's 64-byte limit. */
export function adminLoginKeyboard(
  loginId: string,
  state:
    | 'pending'
    | 'approved'
    | 'blocked'
    | 'unblocked'
    | 'revoked'
    | 'expired',
  name = 'Admin',
): { inline_keyboard: AdminLoginButton[][] } {
  const block: AdminLoginButton = {
    text: 'Блок IP',
    callback_data: `admin_login_block:${loginId}`,
    style: 'danger',
  };
  switch (state) {
    case 'pending':
      return {
        inline_keyboard: [
          [
            {
              text: 'Подтвердить',
              callback_data: `admin_login:${loginId}`,
              style: 'success',
            },
          ],
          [block],
        ],
      };
    case 'approved':
      return {
        inline_keyboard: [
          [{ text: `✅ ${name}`, callback_data: 'noop', style: 'success' }],
          [
            block,
            {
              text: 'Отозвать',
              callback_data: `admin_login_revoke:${loginId}`,
              style: 'primary',
            },
          ],
        ],
      };
    case 'blocked':
      return {
        inline_keyboard: [
          [
            {
              text: `${name} заблокировал`,
              callback_data: 'noop',
              style: 'danger',
            },
          ],
          [
            {
              text: '🔓 Разблокировать',
              callback_data: `admin_login_unblock:${loginId}`,
              style: 'success',
            },
          ],
        ],
      };
    case 'unblocked':
      return {
        inline_keyboard: [
          [
            {
              text: `${name} разблокировал`,
              callback_data: 'noop',
              style: 'success',
            },
          ],
          [block],
        ],
      };
    case 'revoked':
      return {
        inline_keyboard: [
          [
            {
              text: `${name} отозвал`,
              callback_data: 'noop',
              style: 'primary',
            },
          ],
          [block],
        ],
      };
    case 'expired':
      return {
        inline_keyboard: [
          [{ text: '❌ Истекло', callback_data: 'noop', style: 'danger' }],
        ],
      };
  }
}
