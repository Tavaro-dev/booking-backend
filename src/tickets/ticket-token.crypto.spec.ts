import {
  decryptTicketToken,
  encryptTicketToken,
} from './ticket-token.crypto.js';

describe('ticket token crypto', () => {
  const secret = 'test-ticket-token-secret-value-32ch';

  it('round-trips an opaque ticket token', () => {
    const token = 'opaque-ticket-token-value';
    const ciphertext = encryptTicketToken(token, secret);
    expect(ciphertext).not.toContain(token);
    expect(decryptTicketToken(ciphertext, secret)).toBe(token);
  });
});
