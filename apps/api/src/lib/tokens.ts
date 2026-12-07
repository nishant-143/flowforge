import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import { unauthorized } from './errors.js';

/**
 * Two kinds of token, two different trade-offs:
 *
 * ACCESS TOKEN — a JWT (signed JSON). The API verifies the signature with a secret and trusts the
 *   claims WITHOUT a database lookup → fast and stateless, any API instance can verify it.
 *   Downside: it can't be revoked before it expires. So it lives only 15 minutes.
 *
 * REFRESH TOKEN — 32 random bytes, opaque. Meaningless without a database lookup → revocable.
 *   Lives 30 days in an httpOnly cookie that page JavaScript can't read (protection against XSS theft).
 */

const ISSUER = 'flowforge-api';
const AUDIENCE = 'flowforge';

export interface AccessTokenClaims {
  userId: string;
  email: string;
}

export class TokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly accessTtlSeconds: number,
  ) {
    this.key = new TextEncoder().encode(secret);
  }

  async signAccessToken(claims: AccessTokenClaims): Promise<string> {
    return new SignJWT({ email: claims.email })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(claims.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.accessTtlSeconds}s`)
      .sign(this.key);
  }

  async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    try {
      // `algorithms` pins HS256: never let the token itself choose how it is verified
      // (classic JWT attacks: alg "none", or RS256→HS256 confusion).
      const { payload } = await jwtVerify(token, this.key, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') throw unauthorized('Invalid token');
      return { userId: payload.sub, email: payload.email };
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) throw unauthorized('Access token expired', 'TOKEN_EXPIRED');
      throw unauthorized('Invalid access token', 'INVALID_TOKEN');
    }
  }
}

/** 256 bits of randomness — infeasible to guess. base64url so it's cookie/URL safe. */
export const generateRefreshToken = (): string => randomBytes(32).toString('base64url');

/**
 * SHA-256 (fast) is fine here, unlike for passwords: the input already has 256 bits of entropy,
 * so there is nothing to brute-force. Passwords have low entropy, hence slow argon2.
 */
export const hashRefreshToken = (token: string): string => createHash('sha256').update(token).digest('hex');
