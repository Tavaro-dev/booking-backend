import {
  createOpaqueToken,
  hashToken,
  tokenHashesEqual,
} from './token-hash.js';

describe('token hashing', () => {
  it('creates unguessable tokens and stores only a SHA-256 hash', () => {
    const token = createOpaqueToken();
    const digest = hashToken(token);

    expect(token).not.toEqual(digest);
    expect(digest).toHaveLength(64);
    expect(hashToken(token)).toBe(digest);
    expect(tokenHashesEqual(digest, hashToken(token))).toBe(true);
    expect(tokenHashesEqual(digest, hashToken('other'))).toBe(false);
  });
});
