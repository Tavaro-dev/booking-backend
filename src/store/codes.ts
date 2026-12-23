import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function randomCode(length: number): string {
  return Array.from(randomBytes(length), (byte) => ALPHABET[byte & 31]).join('');
}

export function readableTicketCode(): string {
  return randomCode(16);
}

export function bookingCode(): string {
  return `TVR-${randomCode(8)}`;
}

export function readCode(text: string): string {
  return text
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export function photoType(bytes: Uint8Array): string {
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.slice(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (ascii(1, 4) === 'PNG' && bytes[0] === 0x89) {
    return 'image/png';
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return 'image/webp';
  }
  throw new Error('The photo must be a JPEG, PNG or WebP file.');
}

export const MAX_PHOTO = 5 * 1024 * 1024;
export const HOLD_MINUTES = 10;
export const MAX_TICKETS = 10;
export const MAX_HOLDS_PER_IP = 5;
