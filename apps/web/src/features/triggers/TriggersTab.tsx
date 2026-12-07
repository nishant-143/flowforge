import { nextRuns, scheduleProblem } from '@flowforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { createWebhook, getTriggers, removeTrigger, saveSchedule, setTriggerEnabled } from '../../api/endpoints';
import type { ScheduleTrigger, Triggers, WebhookTrigger } from '../../api/types';
import { ConfirmDialog } from '../../components/Dialog';
import { ErrorNotice } from '../../components/ErrorNotice';
import { Field } from '../../components/Field';
import { Lamp } from '../../components/Lamp';
import { relativeTime } from '../../lib/format';

const triggersKey = (workflowId: string) => ['triggers', workflowId] as const;

export function TriggersTab({ workflowId }: { workflowId: string }) {
  const query = useQuery({ queryKey: triggersKey(workflowId), queryFn: () => getTriggers(workflowId) });
  if (query.isError) return <div className="page"><ErrorNotice error={query.error} onRetry={() => void query.refetch()} /></div>;
  if (!query.data) return <div className="page muted">Loading triggers…</div>;
  return (
    <div className="page triggers">
      <p className="page__lede">Start this workflow without pressing Run: on a schedule, or when another service sends it a request. Both run the latest saved version.</p>
      <ScheduleSection workflowId={workflowId} schedule={query.data.schedule} />
      <WebhookSection workflowId={workflowId} webhook={query.data.webhook} />
    </div>
  );
}

// ── Schedule ─────────────────────────────────────────────────────────────────────────────────────

const PRESETS = [
  { label: 'Every hour', cron: '0 * * * *' },
  { label: 'Every day at 09:00', cron: '0 9 * * *' },
  { label: 'Weekdays at 09:00', cron: '0 9 * * 1-5' },
  { label: 'Mondays at 09:00', cron: '0 9 * * 1' },
];

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ZONES: string[] = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [browserZone];

const inZone = (iso: string | Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

function ScheduleSection({ workflowId, schedule }: { workflowId: string; schedule: ScheduleTrigger | null }) {
  const queryClient = useQueryClient();
  const [cron, setCron] = useState(schedule?.cron ?? '0 9 * * 1-5');
  const [timezone, setTimezone] = useState(schedule?.timezone ?? browserZone);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // The editor previews with the SAME shared code the scheduler uses to fire, so the preview can't disagree.
  const problem = useMemo(() => scheduleProblem(cron, timezone), [cron, timezone]);
  const preview = useMemo(() => (problem ? [] : nextRuns(cron, timezone, new Date(), 3)), [cron, timezone, problem]);
  const changed = !schedule || schedule.cron !== cron.trim() || schedule.timezone !== timezone;

  const refresh = () => void queryClient.invalidateQueries({ queryKey: triggersKey(workflowId) });
  const save = useMutation({ mutationFn: () => saveSchedule(workflowId, { cron, timezone, enabled: true }), onSuccess: refresh });
  const toggle = useMutation({ mutationFn: (enabled: boolean) => setTriggerEnabled(workflowId, 'schedule', enabled), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => removeTrigger(workflowId, 'schedule'), onSuccess: refresh });

  return (
    <section className="trigger" aria-labelledby="schedule-heading">
      <h2 id="schedule-heading" className="heading trigger__title">
        Schedule
      </h2>
      <p className="trigger__status">
        {!schedule ? (
          <><Lamp state="pending" label="Off" /><span>Not scheduled.</span></>
        ) : schedule.enabled ? (
          <><Lamp state="succeeded" label="Active" /><span>Active. Next run {schedule.nextRunAt ? inZone(schedule.nextRunAt, schedule.timezone) : 'not planned'} ({schedule.timezone}).{schedule.lastFiredAt && <span className="muted"> Last fired {relativeTime(schedule.lastFiredAt)}.</span>}</span></>
        ) : (
          <><Lamp state="pending" label="Paused" /><span>Paused. Resuming starts from the next time on the schedule; missed times are not run.</span></>
        )}
      </p>
      {schedule?.lastError && <div className="notice">{schedule.lastError}</div>}

      <form
        className="trigger__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) save.mutate();
        }}
      >
        <div className="trigger__row">
          <Field label="When" hint="Cron: minute, hour, day of month, month, day of week." error={problem}>
            {(id) => <input id={id} className="input input--code" spellCheck={false} value={cron} onChange={(e) => setCron(e.target.value)} aria-invalid={problem ? true : undefined} />}
          </Field>
          <Field label="Time zone" hint="Times follow this zone's daylight saving changes.">
            {(id) => (
              <select id={id} className="input" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                {ZONES.map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <div className="trigger__presets" role="group" aria-label="Common schedules">
          {PRESETS.map((p) => (
            <button key={p.cron} type="button" className="button button--small" aria-pressed={cron.trim() === p.cron} onClick={() => setCron(p.cron)}>
              {p.label}
            </button>
          ))}
        </div>
        {preview.length > 0 && (
          <div className="trigger__preview">
            <span className="field__label">Next runs</span>
            <ol className="trigger__times">
              {preview.map((d) => (
                <li key={d.toISOString()}>{inZone(d, timezone)}</li>
              ))}
            </ol>
          </div>
        )}
        {[save, toggle, remove].map((m, i) => m.isError && <ErrorNotice key={i} error={m.error} />)}
        <div className="trigger__actions">
          <button className="button button--primary" disabled={!!problem || !changed || save.isPending}>
            {save.isPending ? 'Saving…' : schedule ? 'Save schedule' : 'Turn on schedule'}
          </button>
          {schedule && (
            <button type="button" className="button" onClick={() => toggle.mutate(!schedule.enabled)} disabled={toggle.isPending}>
              {schedule.enabled ? 'Pause' : 'Resume'}
            </button>
          )}
          {schedule && (
            <button type="button" className="button button--danger" onClick={() => setConfirmRemove(true)}>
              Remove schedule
            </button>
          )}
        </div>
      </form>
      {confirmRemove && (
        <ConfirmDialog
          title="Remove the schedule?"
          body="The workflow stops running on its own. Past runs stay in the run history."
          confirm="Remove schedule"
          cancel="Keep it"
          onConfirm={() => (setConfirmRemove(false), remove.mutate())}
          onCancel={() => setConfirmRemove(false)}
        />
      )}
    </section>
  );
}

// ── Webhook ──────────────────────────────────────────────────────────────────────────────────────

function WebhookSection({ workflowId, webhook }: { workflowId: string; webhook: WebhookTrigger | null }) {
  const queryClient = useQueryClient();
  // Held in component state only: it disappears when the user leaves the page, by design.
  const [secret, setSecret] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'rotate' | 'remove' | null>(null);
  const url = webhook ? `${window.location.origin}${webhook.path}` : '';

  const create = useMutation({
    mutationFn: () => createWebhook(workflowId),
    onSuccess: (r) => {
      setSecret(r.secret);
      queryClient.setQueryData<Triggers>(triggersKey(workflowId), (old) => (old ? { ...old, webhook: r.webhook } : old));
    },
  });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: triggersKey(workflowId) });
  const toggle = useMutation({ mutationFn: (enabled: boolean) => setTriggerEnabled(workflowId, 'webhook', enabled), onSuccess: refresh });
  const remove = useMutation({ mutationFn: () => removeTrigger(workflowId, 'webhook'), onSuccess: () => (setSecret(null), refresh()) });

  return (
    <section className="trigger" aria-labelledby="webhook-heading">
      <h2 id="webhook-heading" className="heading trigger__title">
        Webhook
      </h2>
      {!webhook ? (
        <>
          <p className="trigger__status">
            <Lamp state="pending" label="Off" /><span>Off. Create a webhook to get a URL that starts this workflow when it receives a signed POST request.</span>
          </p>
          {create.isError && <ErrorNotice error={create.error} />}
          <div className="trigger__actions">
            <button className="button button--primary" onClick={() => create.mutate()} disabled={create.isPending}>
              Create webhook
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="trigger__status">
            {webhook.enabled ? (
              <><Lamp state="succeeded" label="Active" /><span>Active. Signed requests to this URL start a run. A JSON body becomes the run's input, just like the input you give Run.</span></>
            ) : (
              <><Lamp state="pending" label="Paused" /><span>Paused. Requests are refused with 404 until you resume it.</span></>
            )}
          </p>
          <div className="field">
            <span className="field__label">URL</span>
            <CopyField value={url} label="Copy URL" />
          </div>

          {secret && (
            <div className="secret-reveal" role="status">
              <p>
                <strong>Copy the signing secret now.</strong> It is shown only this once. If you lose it, replace it.
              </p>
              <CopyField value={secret} label="Copy secret" />
            </div>
          )}

          <details className="trigger__help">
            <summary>How to sign requests</summary>
            <p>
              Send the HMAC-SHA256 of <code>{'<timestamp>.<body>'}</code>, keyed with the secret, in a <code>FlowForge-Signature</code> header. Requests
              more than 5 minutes old are refused. Send the same <code>Idempotency-Key</code> when you retry a delivery, and only one run starts.
            </p>
            <pre className="code-block">{signingExample(url)}</pre>
          </details>

          {[create, toggle, remove].map((m, i) => m.isError && <ErrorNotice key={i} error={m.error} />)}
          <div className="trigger__actions">
            <button className="button" onClick={() => toggle.mutate(!webhook.enabled)} disabled={toggle.isPending}>
              {webhook.enabled ? 'Pause' : 'Resume'}
            </button>
            <button className="button" onClick={() => setConfirm('rotate')}>
              Replace secret
            </button>
            <button className="button button--danger" onClick={() => setConfirm('remove')}>
              Remove webhook
            </button>
          </div>
        </>
      )}
      {confirm === 'rotate' && (
        <ConfirmDialog
          title="Replace the signing secret?"
          body="Requests signed with the current secret are refused from now on. Update the sending service with the new secret straight away."
          confirm="Replace secret"
          cancel="Keep current secret"
          onConfirm={() => (setConfirm(null), create.mutate())}
          onCancel={() => setConfirm(null)}
        />
      )}
      {confirm === 'remove' && (
        <ConfirmDialog
          title="Remove the webhook?"
          body="The URL stops working. Creating a webhook again gives a new URL and a new secret."
          confirm="Remove webhook"
          cancel="Keep it"
          onConfirm={() => (setConfirm(null), remove.mutate())}
          onCancel={() => setConfirm(null)}
        />
      )}
    </section>
  );
}

/** The secret is read from an environment variable, never pasted into code (or into screen shares of this page). */
function signingExample(url: string): string {
  return `import { createHmac } from 'node:crypto';

const secret = process.env.FLOWFORGE_WEBHOOK_SECRET;
const body = JSON.stringify({ orderId: 'A1042' });
const t = Math.floor(Date.now() / 1000);
const v1 = createHmac('sha256', secret).update(\`\${t}.\${body}\`).digest('hex');

await fetch('${url}', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'FlowForge-Signature': \`t=\${t},v1=\${v1}\`,
    'Idempotency-Key': 'order-A1042', // the same on every retry of this delivery
  },
  body,
});`;
}

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-field">
      <code className="copy-field__value">{value}</code>
      <button
        type="button"
        className="button button--small"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          });
        }}
      >
        {copied ? 'Copied' : label}
      </button>
    </div>
  );
}
