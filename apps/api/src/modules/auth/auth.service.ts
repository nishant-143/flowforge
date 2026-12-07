import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { refreshTokens, users, type User } from '../../db/schema.js';
import { conflict, isPgError, notFound, PG_UNIQUE_VIOLATION, unauthorized } from '../../lib/errors.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../../lib/password.js';
import { generateRefreshToken, hashRefreshToken, type TokenService } from '../../lib/tokens.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  createdAt: Date;
}

export interface Session {
  user: PublicUser;
  accessToken: string;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

export interface RequestMeta {
  userAgent?: string | undefined;
}

/** Never leak password_hash: map DB rows to an explicit public shape (an allow-list, not a deny-list). */
export const toPublicUser = (u: User): PublicUser => ({ id: u.id, email: u.email, name: u.name, createdAt: u.createdAt });

export class AuthService {
  constructor(
    private readonly db: Database,
    private readonly tokens: TokenService,
    private readonly refreshTtlDays: number,
  ) {}

  async register(input: RegisterInput, meta: RequestMeta = {}): Promise<Session> {
    const passwordHash = await hashPassword(input.password);
    let user: User;
    try {
      // No "SELECT … WHERE email = ?" first: that check-then-act is a race (two concurrent
      // registrations both see "not taken"). We just INSERT and let the UNIQUE index decide.
      [user] = (await this.db.insert(users).values({ email: input.email, name: input.name, passwordHash }).returning()) as [User];
    } catch (err) {
      if (isPgError(err, PG_UNIQUE_VIOLATION)) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      throw err;
    }
    return this.issueSession(user, randomUUID(), meta);
  }

  async login(input: LoginInput, meta: RequestMeta = {}): Promise<Session> {
    const user = await this.db.query.users.findFirst({ where: eq(users.email, input.email) });
    if (!user) {
      await burnPasswordCheck(input.password); // equalise timing, see password.ts
      throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    if (!(await verifyPassword(user.passwordHash, input.password))) {
      // Same message for "no such user" and "wrong password": don't reveal which emails exist.
      throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    return this.issueSession(user, randomUUID(), meta);
  }

  /**
   * Refresh-token rotation with reuse detection.
   *
   * The critical statement is the conditional UPDATE ("compare-and-set"):
   *   UPDATE refresh_tokens SET revoked_at = now()
   *   WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
   *   RETURNING *
   * If two requests race with the same token, Postgres row-locks the row for the first UPDATE.
   * The second blocks until the first commits, then RE-CHECKS the WHERE clause against the new row
   * version, finds revoked_at set, and updates 0 rows. Exactly one request wins — no explicit lock needed.
   */
  async refresh(rawToken: string, meta: RequestMeta = {}): Promise<Session> {
    const tokenHash = hashRefreshToken(rawToken);
    const now = new Date();

    const outcome = await this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, now)))
        .returning();
      if (!claimed) return { ok: false as const };

      const user = await tx.query.users.findFirst({ where: eq(users.id, claimed.userId) });
      if (!user) return { ok: false as const };

      // Same family: the new token continues this login session's chain.
      const session = await this.issueSession(user, claimed.familyId, meta, tx);
      await tx.update(refreshTokens).set({ replacedById: session.refreshTokenId }).where(eq(refreshTokens.id, claimed.id));
      return { ok: true as const, session };
    });

    if (outcome.ok) {
      const { refreshTokenId: _, ...session } = outcome.session;
      return session;
    }

    // Claim failed. Why? Unknown/expired → plain 401. Already revoked → REUSE: someone presented a
    // token that was already rotated. Either the attacker or the real user holds a stale copy; we
    // can't tell which, so kill the whole session family. This runs OUTSIDE the transaction above:
    // throwing inside it would roll the revocation back.
    const existing = await this.db.query.refreshTokens.findFirst({ where: eq(refreshTokens.tokenHash, tokenHash) });
    if (existing?.revokedAt) {
      await this.revokeFamily(existing.familyId);
      throw unauthorized('Refresh token reuse detected; session revoked', 'TOKEN_REUSED');
    }
    throw unauthorized('Invalid or expired refresh token', 'INVALID_REFRESH_TOKEN');
  }

  /** Logging out ends this device's session family. Idempotent: unknown tokens are ignored. */
  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) return;
    const existing = await this.db.query.refreshTokens.findFirst({
      where: eq(refreshTokens.tokenHash, hashRefreshToken(rawToken)),
    });
    if (existing) await this.revokeFamily(existing.familyId);
  }

  async getUser(userId: string): Promise<PublicUser> {
    const user = await this.db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!user) throw notFound('User not found');
    return toPublicUser(user);
  }

  private async revokeFamily(familyId: string): Promise<void> {
    await this.db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
  }

  /** `executor` lets this run inside a caller's transaction (tx) or standalone (db). */
  private async issueSession(
    user: User,
    familyId: string,
    meta: RequestMeta,
    executor: Pick<Database, 'insert'> = this.db,
  ): Promise<Session & { refreshTokenId: string }> {
    const refreshToken = generateRefreshToken();
    const refreshTokenExpiresAt = new Date(Date.now() + this.refreshTtlDays * 24 * 60 * 60 * 1000);
    const [row] = await executor
      .insert(refreshTokens)
      .values({
        userId: user.id,
        familyId,
        tokenHash: hashRefreshToken(refreshToken),
        expiresAt: refreshTokenExpiresAt,
        userAgent: meta.userAgent?.slice(0, 512),
      })
      .returning({ id: refreshTokens.id });
    const accessToken = await this.tokens.signAccessToken({ userId: user.id, email: user.email });
    return { user: toPublicUser(user), accessToken, refreshToken, refreshTokenExpiresAt, refreshTokenId: row!.id };
  }
}
