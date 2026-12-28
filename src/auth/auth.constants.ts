export const IS_PUBLIC_KEY = 'isPublic';
export const ROLES_KEY = 'roles';
export const REFRESH_COOKIE = 'refresh_token';
export const PASSWORD_MIN_LENGTH = 10;
/** Spaces inside a password are fine, but they don't make up for a short one. The organizer and scanner apps check the same. */
export const NOT_JUST_SPACES = /^\s*(?:\S\s*){8,}$/;
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
/** Wrong passwords for one account: from one address, and from everywhere together. */
export const MAX_FAILS_HERE = 5;
export const MAX_FAILS_ANYWHERE = 50;
export const LOCK_MS = 15 * 60 * 1000;
export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
export const LOGIN_CODE_TRIES = 5;
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
export const GENERIC_REGISTER_MESSAGE =
  'If this email can be registered, a verification message has been sent.';
export const GENERIC_RESET_MESSAGE =
  'If an account exists, a reset message has been sent.';
export const GENERIC_VERIFY_MESSAGE =
  'If an account needs verification, a message has been sent.';
export const INVALID_CREDENTIALS_MESSAGE = 'Invalid email or password';

export function authThrottleLimit(): number {
  const parsed = Number(process.env.AUTH_THROTTLE_LIMIT ?? '5');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

export function authThrottleTtlMs(): number {
  const parsed = Number(process.env.AUTH_THROTTLE_TTL_MS ?? '60000');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
}
