import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SignJWT } from 'jose';
import { TokenService } from './token.service.js';

const SECRET = 'unit-test-jwt-access-secret-value-32';

function service(): TokenService {
  return new TokenService({
    getOrThrow: (key: string) => {
      const values: Record<string, string | number> = {
        JWT_ACCESS_SECRET: SECRET,
        JWT_ISSUER: 'booking-backend',
        JWT_AUDIENCE: 'booking-api',
        JWT_ACCESS_TTL_SECONDS: 900,
      };
      return values[key];
    },
  } as ConfigService);
}

describe('TokenService', () => {
  it('signs and verifies issuer, audience, subject, and session', async () => {
    const tokens = service();
    const jwt = await tokens.signAccessToken('user-1', 'session-1');
    await expect(tokens.verifyAccessToken(jwt)).resolves.toEqual({
      sub: 'user-1',
      sid: 'session-1',
    });
  });

  it('rejects a token with the wrong issuer', async () => {
    const tokens = service();
    const jwt = await new SignJWT({ sid: 'session-1' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('user-1')
      .setIssuer('other-issuer')
      .setAudience('booking-api')
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));

    await expect(tokens.verifyAccessToken(jwt)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects a token with the wrong audience', async () => {
    const tokens = service();
    const jwt = await new SignJWT({ sid: 'session-1' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('user-1')
      .setIssuer('booking-backend')
      .setAudience('other-audience')
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));

    await expect(tokens.verifyAccessToken(jwt)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects an expired token', async () => {
    const tokens = service();
    const jwt = await new SignJWT({ sid: 'session-1' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject('user-1')
      .setIssuer('booking-backend')
      .setAudience('booking-api')
      .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
      .sign(new TextEncoder().encode(SECRET));

    await expect(tokens.verifyAccessToken(jwt)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});
