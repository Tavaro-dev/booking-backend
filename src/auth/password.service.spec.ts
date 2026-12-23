import { PasswordService } from './password.service.js';

describe('PasswordService', () => {
  const passwords = new PasswordService();

  it('hashes with Argon2id and verifies the original password', async () => {
    const digest = await passwords.hash('CorrectHorseBattery');

    expect(digest.startsWith('$argon2id$')).toBe(true);
    await expect(passwords.verify('CorrectHorseBattery', digest)).resolves.toBe(
      true,
    );
    await expect(passwords.verify('wrong-password', digest)).resolves.toBe(false);
  });

  it('returns false for a missing hash without throwing', async () => {
    await expect(
      passwords.verify('CorrectHorseBattery', undefined),
    ).resolves.toBe(false);
  });
});
