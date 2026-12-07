import { randomUUID } from 'node:crypto';
import { nextRun, nextRuns, type ScheduleInput } from '@flowforge/shared';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { workflowTriggers, type WorkflowTrigger } from '../../db/schema.js';
import { AppError, notFound } from '../../lib/errors.js';
import { hashBytes } from '../../lib/idempotency.js';
import type { SecretBox } from '../../lib/secret-box.js';
import type { CreatedRun } from '../execution/orchestrator.js';
import type { RunService } from '../execution/runs.service.js';
import { newWebhookSecret, SIGNATURE_HEADER, verifySignature } from './signature.js';

export interface WebhookView {
  id: string;
  enabled: boolean;
  path: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScheduleView {
  id: string;
  enabled: boolean;
  cron: string;
  timezone: string;
  nextRunAt: Date | null;
  lastFiredAt: Date | null;
  lastError: string | null;
  /** The next few fire times, for the UI to show "Next: Mon 9 Dec, 09:00". */
  upcoming: Date[];
}

export interface TriggersView {
  webhook: WebhookView | null;
  schedule: ScheduleView | null;
}

/** A webhook delivery, as the route hands it over: raw bytes plus the headers we need. */
export interface IncomingWebhook {
  rawBody: Buffer;
  contentType: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  signature: string | undefined;
  idempotencyKey: string | null;
}

const webhookAad = (id: string) => `webhook:${id}`;

const toWebhookView = (t: WorkflowTrigger): WebhookView => ({ id: t.id, enabled: t.enabled, path: `/api/hooks/${t.id}`, createdAt: t.createdAt, updatedAt: t.updatedAt });

function toScheduleView(t: WorkflowTrigger, now: Date): ScheduleView {
  return {
    id: t.id,
    enabled: t.enabled,
    cron: t.cron!,
    timezone: t.timezone!,
    nextRunAt: t.enabled ? t.nextRunAt : null,
    lastFiredAt: t.lastFiredAt,
    lastError: t.lastError,
    upcoming: t.enabled ? nextRuns(t.cron!, t.timezone!, now, 3) : [],
  };
}

export class TriggerService {
  constructor(
    private readonly db: Database,
    private readonly runs: RunService,
    private readonly box: SecretBox,
    private readonly opts: { webhookToleranceSeconds: number; now?: () => Date },
  ) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  async get(ownerId: string, workflowId: string): Promise<TriggersView> {
    await this.runs.assertWorkflowOwned(ownerId, workflowId);
    const rows = await this.db.select().from(workflowTriggers).where(eq(workflowTriggers.workflowId, workflowId));
    const webhook = rows.find((r) => r.type === 'webhook');
    const schedule = rows.find((r) => r.type === 'schedule');
    return { webhook: webhook ? toWebhookView(webhook) : null, schedule: schedule ? toScheduleView(schedule, this.now()) : null };
  }

  // ── Schedule ────────────────────────────────────────────────────────────────────────────────

  /**
   * Create or update the schedule. next_run_at is always computed from NOW: changing the cron, or
   * re-enabling after a pause, never "catches up" on fire times that passed while it was off.
   */
  async setSchedule(ownerId: string, workflowId: string, input: ScheduleInput): Promise<ScheduleView> {
    if (input.enabled) await this.runs.loadRunnable(ownerId, workflowId); // 404 / archived / never saved
    else await this.runs.assertWorkflowOwned(ownerId, workflowId);
    const now = this.now();
    const values = {
      cron: input.cron,
      timezone: input.timezone,
      enabled: input.enabled,
      nextRunAt: input.enabled ? nextRun(input.cron, input.timezone, now) : null,
      lastError: null,
      updatedAt: now,
    };
    const [row] = await this.db
      .insert(workflowTriggers)
      .values({ id: randomUUID(), workflowId, ownerId, type: 'schedule', ...values })
      .onConflictDoUpdate({ target: [workflowTriggers.workflowId, workflowTriggers.type], set: values })
      .returning();
    return toScheduleView(row!, now);
  }

  // ── Webhook ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Create the webhook, or replace its secret. The secret is returned HERE AND NEVER AGAIN: we store
   * it sealed, and GET shows only the URL. Lost it? Replace it. (Same model as GitHub/Stripe.)
   * Replacing takes effect immediately; requests signed with the old secret start failing.
   */
  async createOrRotateWebhook(ownerId: string, workflowId: string): Promise<{ webhook: WebhookView; secret: string; created: boolean }> {
    await this.runs.assertWorkflowOwned(ownerId, workflowId);
    const secret = newWebhookSecret();
    const [existing] = await this.db
      .select()
      .from(workflowTriggers)
      .where(and(eq(workflowTriggers.workflowId, workflowId), eq(workflowTriggers.type, 'webhook')));
    const id = existing?.id ?? randomUUID();
    const sealed = this.box.seal(secret, webhookAad(id));
    const [row] = existing
      ? await this.db.update(workflowTriggers).set({ secretSealed: sealed, updatedAt: this.now() }).where(eq(workflowTriggers.id, id)).returning()
      : await this.db.insert(workflowTriggers).values({ id, workflowId, ownerId, type: 'webhook', secretSealed: sealed }).returning();
    return { webhook: toWebhookView(row!), secret, created: !existing };
  }

  async setEnabled(ownerId: string, workflowId: string, type: 'webhook' | 'schedule', enabled: boolean): Promise<TriggersView> {
    const trigger = await this.find(ownerId, workflowId, type);
    if (type === 'schedule') {
      await this.setSchedule(ownerId, workflowId, { cron: trigger.cron!, timezone: trigger.timezone!, enabled });
    } else {
      await this.db.update(workflowTriggers).set({ enabled, updatedAt: this.now() }).where(eq(workflowTriggers.id, trigger.id));
    }
    return this.get(ownerId, workflowId);
  }

  async remove(ownerId: string, workflowId: string, type: 'webhook' | 'schedule'): Promise<void> {
    const trigger = await this.find(ownerId, workflowId, type);
    await this.db.delete(workflowTriggers).where(eq(workflowTriggers.id, trigger.id));
  }

  /**
   * Public entry point: POST /api/hooks/:id. Order matters:
   *   1. find the trigger (unknown OR disabled → the same 404: don't reveal which)
   *   2. verify the signature over the RAW bytes, before parsing anything
   *   3. parse the body
   *   4. start the run idempotently
   */
  async receive(triggerId: string, hook: IncomingWebhook): Promise<CreatedRun> {
    const [trigger] = await this.db
      .select()
      .from(workflowTriggers)
      .where(and(eq(workflowTriggers.id, triggerId), eq(workflowTriggers.type, 'webhook'), eq(workflowTriggers.enabled, true)));
    if (!trigger) throw notFound('Webhook not found');

    const secret = this.box.open(trigger.secretSealed!, webhookAad(trigger.id));
    const verified = verifySignature(hook.signature, hook.rawBody, secret, Math.floor(this.now().getTime() / 1000), this.opts.webhookToleranceSeconds);
    if (!verified.ok) throw new AppError(401, 'INVALID_SIGNATURE', verified.message, { reason: verified.reason });

    // The INPUT CONTRACT belongs to the workflow, not to the trigger: a JSON object body becomes the input
    // as-is, exactly like the input of a manual run, so `{{ input.orderId }}` works however the run started.
    // (The first version nested it under input.body; the end-to-end test caught a workflow that then failed
    // only when started by webhook.) Anything else — text, an array — arrives as { body }.
    const body = parseBody(hook);
    const input = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : { body };

    // Senders retry (at-least-once), and a captured request can be re-sent within the tolerance window.
    // Both arrive with the SAME signature, so it doubles as a dedupe key when the sender gives none.
    const idempotencyKey = hook.idempotencyKey ? `webhook:key:${hook.idempotencyKey}` : `webhook:sig:${verified.signature}`;
    return this.runs.start(trigger.ownerId, trigger.workflowId, input, {
      trigger: 'webhook',
      triggerId: trigger.id,
      idempotencyKey,
      // The raw bytes, not `input`: receivedAt differs between a request and its retry.
      requestHash: hashBytes(hook.rawBody),
      // Who sent it and when: in the run's event log, out of the input.
      triggerData: { headers: pickHeaders(hook.headers), receivedAt: this.now().toISOString() },
    });
  }

  private async find(ownerId: string, workflowId: string, type: 'webhook' | 'schedule'): Promise<WorkflowTrigger> {
    const [row] = await this.db
      .select()
      .from(workflowTriggers)
      .where(and(eq(workflowTriggers.workflowId, workflowId), eq(workflowTriggers.ownerId, ownerId), eq(workflowTriggers.type, type)));
    if (!row) throw notFound(type === 'webhook' ? 'This workflow has no webhook' : 'This workflow has no schedule');
    return row;
  }
}

function parseBody(hook: IncomingWebhook): unknown {
  if (hook.rawBody.length === 0) return null;
  const text = hook.rawBody.toString('utf8');
  if (!hook.contentType?.includes('json')) return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'The body is not valid JSON. Send JSON, or a different Content-Type for plain text.');
  }
}

/**
 * Only headers a workflow plausibly needs (event type, delivery id, content type). Never Authorization or
 * Cookie: run inputs are stored and shown in the UI.
 */
function pickHeaders(headers: IncomingWebhook['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const keep = name === 'content-type' || name === 'user-agent' || (name.startsWith('x-') && !name.startsWith('x-forwarded-'));
    if (keep && name !== SIGNATURE_HEADER) out[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}
