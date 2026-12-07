import { randomUUID } from 'node:crypto';
import type { CredentialInput, CredentialSecret, WorkflowDefinition } from '@flowforge/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { credentials, type Credential } from '../../db/schema.js';
import { AppError, badRequest, conflict, isPgError, notFound, PG_UNIQUE_VIOLATION } from '../../lib/errors.js';
import type { SecretBox } from '../../lib/secret-box.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** What the API returns. Note what is NOT here: the secret, in any form. */
export interface CredentialSummary {
  id: string;
  name: string;
  type: Credential['type'];
  hint: string;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const toSummary = (c: Credential): CredentialSummary => ({
  id: c.id,
  name: c.name,
  type: c.type,
  hint: c.hint,
  lastUsedAt: c.lastUsedAt,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

/** The AAD: a sealed secret only opens in the row (and for the owner) it was written for. */
const aadFor = (id: string, ownerId: string) => `credential:${id}:${ownerId}`;

/**
 * Enough to tell credentials apart, too little to be useful to an attacker. Showing the last 4 characters
 * of a 6-character secret would give away most of it, so short secrets get no hint.
 */
function hintFor(input: CredentialInput): string {
  const tail = (s: string) => (s.length >= 16 ? `…${s.slice(-4)}` : '');
  switch (input.type) {
    case 'bearer':
      return tail(input.token);
    case 'header':
      return [input.headerName, tail(input.value)].filter(Boolean).join(' ');
    case 'basic':
      return input.username;
  }
}

function secretOf(input: CredentialInput): CredentialSecret {
  switch (input.type) {
    case 'bearer':
      return { type: 'bearer', token: input.token };
    case 'header':
      return { type: 'header', headerName: input.headerName, value: input.value };
    case 'basic':
      return { type: 'basic', username: input.username, password: input.password };
  }
}

/** Raised in the worker when a task's credential can't be used. Never retryable: retrying won't bring it back. */
export class CredentialUnavailableError extends Error {
  override name = 'CredentialUnavailableError';
}

export class CredentialService {
  constructor(
    private readonly db: Database,
    private readonly box: SecretBox,
  ) {}

  async list(ownerId: string): Promise<CredentialSummary[]> {
    const rows = await this.db.select().from(credentials).where(eq(credentials.ownerId, ownerId)).orderBy(asc(credentials.name));
    return rows.map(toSummary);
  }

  async create(ownerId: string, input: CredentialInput): Promise<CredentialSummary> {
    const id = randomUUID(); // generated here because it is part of the AAD
    try {
      const [row] = await this.db
        .insert(credentials)
        .values({ id, ownerId, name: input.name, type: input.type, hint: hintFor(input), secretSealed: this.seal(id, ownerId, input) })
        .returning();
      return toSummary(row!);
    } catch (err) {
      throw this.mapNameTaken(err);
    }
  }

  /** Replace name, type and secret. The id stays, so every workflow using it picks up the new secret. */
  async replace(ownerId: string, id: string, input: CredentialInput): Promise<CredentialSummary> {
    try {
      const [row] = await this.db
        .update(credentials)
        .set({ name: input.name, type: input.type, hint: hintFor(input), secretSealed: this.seal(id, ownerId, input), updatedAt: new Date() })
        .where(and(eq(credentials.id, id), eq(credentials.ownerId, ownerId)))
        .returning();
      if (!row) throw notFound('Credential not found');
      return toSummary(row);
    } catch (err) {
      throw this.mapNameTaken(err);
    }
  }

  /**
   * Refuse to delete a credential that a workflow's current version uses.
   *
   * Race: "delete" and "save a workflow that uses it" at the same moment. Both check, both pass, both commit,
   * and the workflow references a credential that no longer exists. We prevent that with row locks:
   *   delete takes FOR UPDATE on the credential row BEFORE checking usage;
   *   save   takes FOR SHARE  on every credential it references (assertUsable, below).
   * The two lock modes conflict, so one transaction waits for the other and then sees its result.
   */
  async delete(ownerId: string, id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .select({ id: credentials.id })
        .from(credentials)
        .where(and(eq(credentials.id, id), eq(credentials.ownerId, ownerId)))
        .for('update');
      if (!row) throw notFound('Credential not found');
      const users = await this.workflowsUsing(tx, ownerId, id);
      if (users.length > 0) {
        throw new AppError(409, 'CREDENTIAL_IN_USE', `Used by ${users.map((w) => w.name).join(', ')}. Remove it from those workflows first.`, {
          workflows: users,
        });
      }
      await tx.delete(credentials).where(eq(credentials.id, id));
    });
  }

  /**
   * Called inside the save-definition transaction. Every credentialId must exist AND belong to the person
   * saving. Without the owner check, anyone who learned (or guessed) a credential's UUID could reference it
   * from their own workflow and send its secret to a server they control: an IDOR (insecure direct object
   * reference). Checking ids at save time gives a clear error early; the worker checks again at run time.
   */
  async assertUsable(tx: Tx, ownerId: string, definition: WorkflowDefinition): Promise<void> {
    const refs = definition.tasks.flatMap((t, index) => (t.type === 'http' && t.config.credentialId ? [{ index, id: t.config.credentialId }] : []));
    if (refs.length === 0) return;
    const found = await tx
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.ownerId, ownerId), inArray(credentials.id, [...new Set(refs.map((r) => r.id))])))
      .for('share');
    const ok = new Set(found.map((f) => f.id));
    const missing = refs.filter((r) => !ok.has(r.id));
    if (missing.length > 0) {
      throw badRequest(
        'Workflow definition is invalid',
        missing.map((m) => ({ path: `tasks.${m.index}.config.credentialId`, message: 'Credential not found' })),
      );
    }
  }

  /**
   * Worker side: decrypt for a task of a run owned by `ownerId`. The owner check repeats the save-time
   * check (defence in depth: the run may be of an old version saved before the credential was replaced or
   * deleted). Errors here say what happened without ever including the secret.
   */
  async resolve(ownerId: string, id: string): Promise<CredentialSecret> {
    const [row] = await this.db.select().from(credentials).where(and(eq(credentials.id, id), eq(credentials.ownerId, ownerId)));
    if (!row) throw new CredentialUnavailableError('The credential this task uses was deleted. Choose another credential and save the workflow.');
    let secret: CredentialSecret;
    try {
      secret = JSON.parse(this.box.open(row.secretSealed, aadFor(row.id, row.ownerId))) as CredentialSecret;
    } catch {
      throw new CredentialUnavailableError(`Credential "${row.name}" could not be decrypted. Check CREDENTIALS_ENCRYPTION_KEY on the worker.`);
    }
    // Best effort: a failed bookkeeping write must not fail the task.
    void this.db
      .update(credentials)
      .set({ lastUsedAt: new Date() })
      .where(eq(credentials.id, id))
      .catch(() => undefined);
    return secret;
  }

  private seal(id: string, ownerId: string, input: CredentialInput): string {
    return this.box.seal(JSON.stringify(secretOf(input)), aadFor(id, ownerId));
  }

  private mapNameTaken(err: unknown): unknown {
    return isPgError(err, PG_UNIQUE_VIOLATION) ? conflict('CREDENTIAL_NAME_TAKEN', 'You already have a credential with this name. Choose another name.') : err;
  }

  private workflowsUsing(tx: Tx, ownerId: string, credentialId: string) {
    // Current versions only: old versions are history. A resumed run of an old version that needs a deleted
    // credential fails with a clear message (CredentialUnavailableError) instead.
    return tx
      .execute<{ id: string; name: string }>(
        sql`SELECT w.id, w.name
              FROM workflows w
              JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_version
             WHERE w.owner_id = ${ownerId}
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(v.definition->'tasks') t
                            WHERE t->'config'->>'credentialId' = ${credentialId})
             ORDER BY w.name`,
      )
      .then((r) => r.rows);
  }
}
