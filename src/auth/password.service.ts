import { Injectable } from '@nestjs/common';
import { hash, verify, type Options } from '@node-rs/argon2';

// 2 is Argon2id. The package types expose it as a const enum, which this
// project's isolatedModules compile cannot read.
const ARGON2_OPTIONS: Options = {
  algorithm: 2,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

@Injectable()
export class PasswordService {
  private dummyHashPromise: Promise<string> | undefined;

  hash(password: string): Promise<string> {
    return hash(password, ARGON2_OPTIONS);
  }

  async verify(password: string, passwordHash: string | undefined): Promise<boolean> {
    const hashToCheck = passwordHash ?? (await this.dummyHash());
    try {
      const matches = await verify(hashToCheck, password);
      return Boolean(passwordHash) && matches;
    } catch {
      return false;
    }
  }

  private dummyHash(): Promise<string> {
    this.dummyHashPromise ??= this.hash('dummy-password-for-timing-safety');
    return this.dummyHashPromise;
  }
}
