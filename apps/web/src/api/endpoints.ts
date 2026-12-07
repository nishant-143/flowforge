import type { CredentialInput, ScheduleInput, WorkflowDefinitionInput } from '@flowforge/shared';
import { api } from './client';
import { clearSession, setSession } from './session';
import type { Credential, RunDetail, RunEvent, ScheduleTrigger, Triggers, User, VersionSummary, WebhookTrigger, WorkflowDetail, WorkflowListItem, WorkflowRun } from './types';

/** One function per endpoint: the only place that knows URLs, methods and response envelopes. */

const ifMatch = (revision: number) => ({ 'If-Match': `"${revision}"` });

// ── Auth ─────────────────────────────────────────────────────────────────────────────────────────
type SessionBody = { user: User; accessToken: string };

export async function signIn(email: string, password: string): Promise<User> {
  const { data } = await api.request<SessionBody>('/api/auth/login', { method: 'POST', body: { email, password }, auth: false });
  setSession(data.accessToken, data.user);
  return data.user;
}

export async function signUp(name: string, email: string, password: string): Promise<User> {
  const { data } = await api.request<SessionBody>('/api/auth/register', { method: 'POST', body: { name, email, password }, auth: false });
  setSession(data.accessToken, data.user);
  return data.user;
}

export async function signOut(): Promise<void> {
  try {
    await api.request('/api/auth/logout', { method: 'POST', auth: false });
  } finally {
    clearSession();
  }
}

/** On page load: the access token died with the previous page, but the refresh cookie may live on. */
export async function restoreSession(): Promise<void> {
  try {
    await api.refresh();
  } catch {
    clearSession();
  }
}

// ── Workflows ────────────────────────────────────────────────────────────────────────────────────
export async function listWorkflows(params: { search?: string; cursor?: string | null }) {
  const qs = new URLSearchParams({ limit: '25' });
  if (params.search) qs.set('search', params.search);
  if (params.cursor) qs.set('cursor', params.cursor);
  return (await api.request<{ items: WorkflowListItem[]; nextCursor: string | null }>(`/api/workflows?${qs}`)).data;
}

export async function getWorkflow(id: string): Promise<WorkflowDetail> {
  return (await api.request<{ workflow: WorkflowDetail }>(`/api/workflows/${id}`)).data.workflow;
}

export async function createWorkflow(name: string, definition?: WorkflowDefinitionInput): Promise<WorkflowDetail> {
  return (await api.request<{ workflow: WorkflowDetail }>('/api/workflows', { method: 'POST', body: { name, definition } })).data.workflow;
}

export async function renameWorkflow(id: string, revision: number, name: string): Promise<WorkflowDetail> {
  return (await api.request<{ workflow: WorkflowDetail }>(`/api/workflows/${id}`, { method: 'PATCH', body: { name }, headers: ifMatch(revision) })).data
    .workflow;
}

export async function setArchived(id: string, revision: number, archived: boolean): Promise<WorkflowDetail> {
  return (await api.request<{ workflow: WorkflowDetail }>(`/api/workflows/${id}`, { method: 'PATCH', body: { archived }, headers: ifMatch(revision) }))
    .data.workflow;
}

/** Optimistic concurrency: fails with 412 REVISION_CONFLICT if someone saved since `revision`. */
export async function saveDefinition(id: string, revision: number, definition: WorkflowDefinitionInput): Promise<WorkflowDetail> {
  return (
    await api.request<{ workflow: WorkflowDetail }>(`/api/workflows/${id}/definition`, {
      method: 'PUT',
      body: { definition },
      headers: ifMatch(revision),
    })
  ).data.workflow;
}

export async function listVersions(id: string): Promise<VersionSummary[]> {
  return (await api.request<{ versions: VersionSummary[] }>(`/api/workflows/${id}/versions`)).data.versions;
}

export async function duplicateWorkflow(id: string): Promise<WorkflowDetail> {
  return (await api.request<{ workflow: WorkflowDetail }>(`/api/workflows/${id}/duplicate`, { method: 'POST' })).data.workflow;
}

// ── Runs ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * `idempotencyKey`: one per intended run. If the response is lost and the request is sent again (or the
 * button is pressed twice), the server returns the run the first request started instead of a second one.
 */
export async function startRun(workflowId: string, input: Record<string, unknown> = {}, idempotencyKey?: string): Promise<WorkflowRun> {
  const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined;
  return (await api.request<{ run: WorkflowRun }>(`/api/workflows/${workflowId}/runs`, { method: 'POST', body: { input }, headers })).data.run;
}

export async function listRuns(workflowId: string): Promise<WorkflowRun[]> {
  return (await api.request<{ runs: WorkflowRun[] }>(`/api/workflows/${workflowId}/runs`)).data.runs;
}

export async function getRun(runId: string): Promise<RunDetail> {
  return (await api.request<RunDetail>(`/api/runs/${runId}`)).data;
}

export async function cancelRun(runId: string): Promise<RunDetail> {
  return (await api.request<RunDetail>(`/api/runs/${runId}/cancel`, { method: 'POST' })).data;
}

export async function resumeRun(runId: string): Promise<RunDetail> {
  return (await api.request<RunDetail>(`/api/runs/${runId}/resume`, { method: 'POST' })).data;
}

export async function listRunEvents(runId: string, after = 0): Promise<RunEvent[]> {
  return (await api.request<{ events: RunEvent[] }>(`/api/runs/${runId}/events?after=${after}`)).data.events;
}

// ── Credentials (write-only secrets: no endpoint returns one) ───────────────────────────────────
export async function listCredentials(): Promise<Credential[]> {
  return (await api.request<{ credentials: Credential[] }>('/api/credentials')).data.credentials;
}

export async function createCredential(input: CredentialInput): Promise<Credential> {
  return (await api.request<{ credential: Credential }>('/api/credentials', { method: 'POST', body: input })).data.credential;
}

export async function replaceCredential(id: string, input: CredentialInput): Promise<Credential> {
  return (await api.request<{ credential: Credential }>(`/api/credentials/${id}`, { method: 'PUT', body: input })).data.credential;
}

export async function deleteCredential(id: string): Promise<void> {
  await api.request(`/api/credentials/${id}`, { method: 'DELETE' });
}

// ── Triggers ─────────────────────────────────────────────────────────────────────────────────────
const triggersUrl = (workflowId: string) => `/api/workflows/${workflowId}/triggers`;

export async function getTriggers(workflowId: string): Promise<Triggers> {
  return (await api.request<Triggers>(triggersUrl(workflowId))).data;
}

export async function saveSchedule(workflowId: string, input: ScheduleInput): Promise<ScheduleTrigger> {
  return (await api.request<{ schedule: ScheduleTrigger }>(`${triggersUrl(workflowId)}/schedule`, { method: 'PUT', body: input })).data.schedule;
}

/** Creates the webhook or replaces its secret. The secret is in this response only. */
export async function createWebhook(workflowId: string): Promise<{ webhook: WebhookTrigger; secret: string }> {
  return (await api.request<{ webhook: WebhookTrigger; secret: string }>(`${triggersUrl(workflowId)}/webhook`, { method: 'POST' })).data;
}

export async function setTriggerEnabled(workflowId: string, type: 'webhook' | 'schedule', enabled: boolean): Promise<Triggers> {
  return (await api.request<Triggers>(`${triggersUrl(workflowId)}/${type}`, { method: 'PATCH', body: { enabled } })).data;
}

export async function removeTrigger(workflowId: string, type: 'webhook' | 'schedule'): Promise<void> {
  await api.request(`${triggersUrl(workflowId)}/${type}`, { method: 'DELETE' });
}
