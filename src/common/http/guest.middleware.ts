import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

type Guest = Request & { staffKey?: string };

/** Whether a request comes from the Tavaro websites. Without a key, as in development, every request does. */
export function fromTavaro(given: string | undefined, key: string | undefined): boolean {
  if (!key) {
    return true;
  }
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Guests reach us through the websites' servers, so without this they would all share one address and its limits.
 * The websites send the guest's own address, which counts only together with their key.
 */
export function guestMiddleware(key: string | undefined) {
  return (req: Guest, _res: Response, next: NextFunction): void => {
    if (fromTavaro(req.header('x-bff-key'), key)) {
      const ip = req.header('x-guest-ip') ?? '';
      if (isIP(ip)) {
        Object.defineProperty(req, 'ip', { value: ip, configurable: true });
      }
      req.staffKey = req.header('authorization');
    }
    next();
  };
}

/** What a request's limit is counted under: staff by their sign-in, as a gate shares one Wi-Fi, and guests by address. */
export function limitBy(req: Guest): string {
  return req.staffKey ?? req.ip ?? '';
}
