/**
 * End-to-end smoke test in a real browser (your installed Chrome, via playwright-core).
 * Needs the stack running:  npm run dev:api, npm run dev:worker (apps/server), npm run dev (apps/web).
 * Run:  npx tsx e2e/smoke.ts [screenshot-dir]
 *
 * It exercises the paths unit tests can't: real cookies through the Vite proxy, real SSE through a
 * real proxy, React Flow in a real layout engine, and the whole run lifecycle with live updates.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, type Page } from 'playwright-core';

const WEB = 'http://localhost:5173';
const shots = process.argv[2] ?? 'e2e-screenshots';
mkdirSync(shots, { recursive: true });

// ── A small fake "outside world" for the workflow to call ──────────────────────────────────────
const flakyHits = new Map<string, number>();
let lastPaymentAuth: string | undefined;
let shippingDown = true;
const fake = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://x');
  const json = (status: number, body: unknown) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)));
  const order = /^\/orders\/(\w+)$/.exec(url.pathname);
  if (order) return json(200, { id: order[1], customer: { email: 'dana@example.com' }, items: [{ sku: 'TEA-01', qty: 2 }, { sku: 'MUG-07', qty: 1 }] });
  if (url.pathname === '/inventory') return setTimeout(() => json(200, { inStock: true }), Number(url.searchParams.get('ms') ?? 2500));
  if (url.pathname === '/payments') {
    const key = url.searchParams.get('key')!;
    lastPaymentAuth = req.headers.authorization;
    flakyHits.set(key, (flakyHits.get(key) ?? 0) + 1);
    return flakyHits.get(key) === 1 ? json(503, { error: 'Payment provider busy' }) : json(200, { charged: true, amount: 24.5 });
  }
  if (url.pathname === '/shipping') return shippingDown ? json(500, { error: 'Shipping service down' }) : json(200, { label: 'LBL-889' });
  json(404, { error: 'not found' });
});
await new Promise<void>((r) => fake.listen(4555, r));
const F = 'http://localhost:4555';

const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
const password = 'correct-horse-battery';
let step = 0;
const shot = async (page: Page, name: string) => page.screenshot({ path: `${shots}/${String(++step).padStart(2, '0')}-${name}.png` });
const check = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`✗ ${msg}`);
  console.log(`✓ ${msg}`);
};

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
const page = await context.newPage();
const consoleErrors: string[] = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(String(e)));

try {
  // ── Sign up ────────────────────────────────────────────────────────────────────────────────
  await page.goto(`${WEB}/workflows`);
  await page.waitForURL('**/sign-in');
  check(true, 'a signed-out visitor is sent to sign in');
  await page.waitForTimeout(2900); // let the hero sequence finish
  await shot(page, 'sign-in');

  await page.getByRole('link', { name: 'Create an account' }).click();
  await page.getByLabel('Name').fill('Dana Okafor');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('short');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByText('Password must be at least 8 characters').waitFor();
  check(true, 'server validation errors appear next to the field');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.waitForURL('**/workflows');
  await page.getByText('No workflows yet').waitFor();
  check(true, 'new account lands on the empty workflow list');
  await shot(page, 'workflows-empty');

  // ── Session survives a reload (access token in memory → restored from the refresh cookie) ─
  await page.reload();
  await page.getByText('No workflows yet').waitFor();
  check(true, 'reload keeps the user signed in (refresh cookie through the Vite proxy)');

  // ── Build a workflow in the editor ─────────────────────────────────────────────────────────
  await page.getByRole('button', { name: 'New workflow' }).click();
  await page.waitForURL(/\/workflows\/[0-9a-f-]{36}$/);
  await page.getByText('Start with a task').waitFor();
  await shot(page, 'editor-empty');

  await page.getByRole('button', { name: 'Add an HTTP request' }).click();
  await page.getByLabel('Name').fill('Fetch order');
  await page.getByLabel('Key').fill('fetchOrder');
  await page.getByLabel('URL').fill(`${F}/orders/{{ input.orderId }}`);
  await page.getByRole('toolbar', { name: 'Add a task' }).getByRole('button', { name: 'Log' }).click();
  await page.getByLabel('Name').fill('Announce');
  await page.getByLabel('Message').fill('Order {{ tasks.fetchOrder.output.body.id }} fetched');
  await page.locator('.section--invalid').waitFor();
  check(true, 'referencing a task that is not upstream marks the task invalid before saving');
  check(await page.getByRole('button', { name: 'Save', exact: true }).isDisabled(), 'Save is disabled while the workflow is invalid');
  await shot(page, 'editor-invalid');

  // Connect Fetch order → Announce by dragging between terminals.
  const src = page.locator('.react-flow__node').nth(0).locator('.react-flow__handle.source');
  const dst = page.locator('.react-flow__node').nth(1).locator('.react-flow__handle.target');
  await src.hover();
  await page.mouse.down();
  await dst.hover();
  await dst.hover({ position: { x: 4, y: 6 } });
  await page.mouse.up();
  await page.locator('.react-flow__edge').first().waitFor({ state: 'attached' }); // an SVG <g> has no box of its own
  check((await page.locator('.section--invalid').count()) === 0, 'connecting the dependency makes the reference valid');

  // A loop must be impossible to draw: Announce → Fetch order.
  const src2 = page.locator('.react-flow__node').nth(1).locator('.react-flow__handle.source');
  const dst2 = page.locator('.react-flow__node').nth(0).locator('.react-flow__handle.target');
  await src2.hover();
  await page.mouse.down();
  await dst2.hover();
  await dst2.hover({ position: { x: 4, y: 6 } });
  await page.mouse.up();
  check((await page.locator('.react-flow__edge').count()) === 1, 'a connection that would create a cycle is refused');

  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Saved as version 1').waitFor();
  check(true, 'saving creates version 1');

  // ── Conflict: someone else saves this workflow meanwhile (simulated through the API) ────────
  const workflowId = page.url().split('/').pop()!;
  const token = await apiLogin();
  const latest = await api(`/api/workflows/${workflowId}`, token);
  const definition = {
    tasks: [
      { key: 'fetchOrder', name: 'Fetch order', type: 'http', dependsOn: [], config: { method: 'GET', url: `${F}/orders/{{ input.orderId }}` }, position: { x: 0, y: 110 } },
      { key: 'checkStock', name: 'Check stock', type: 'http', dependsOn: ['fetchOrder'], config: { method: 'GET', url: `${F}/inventory?ms=2500` }, position: { x: 290, y: 0 } },
      {
        key: 'chargeCard',
        name: 'Charge card',
        type: 'http',
        dependsOn: ['fetchOrder'],
        config: { method: 'POST', url: `${F}/payments?key=${randomUUID()}`, body: { email: '{{ tasks.fetchOrder.output.body.customer.email }}' } },
        retry: { maxAttempts: 3, backoff: 'fixed', initialDelayMs: 1800 },
        position: { x: 290, y: 220 },
      },
      {
        key: 'summary',
        name: 'Build summary',
        type: 'transform',
        dependsOn: ['checkStock', 'chargeCard'],
        config: { expression: '{ "order": tasks.fetchOrder.output.body.id, "items": $count(tasks.fetchOrder.output.body.items), "paid": tasks.chargeCard.output.body.amount }' },
        position: { x: 580, y: 110 },
      },
      { key: 'ship', name: 'Book shipping', type: 'http', dependsOn: ['summary'], config: { method: 'POST', url: `${F}/shipping`, body: { order: '{{ tasks.summary.output.order }}' } }, position: { x: 870, y: 40 } },
      { key: 'announce', name: 'Announce', type: 'log', dependsOn: ['summary'], config: { message: 'Order {{ tasks.summary.output.order }} paid {{ tasks.summary.output.paid }}' }, position: { x: 870, y: 190 } },
    ],
  };
  await api(`/api/workflows/${workflowId}/definition`, token, { method: 'PUT', body: { definition }, ifMatch: latest.workflow.revision });
  await api(`/api/workflows/${workflowId}`, token, { method: 'PATCH', body: { name: 'Order fulfilment', description: 'Fetch an order, check stock and charge the card in parallel, then ship.' }, ifMatch: latest.workflow.revision + 1 });

  await page.getByLabel('Name').fill('Announce order');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('was saved somewhere else').waitFor();
  check(true, 'a stale save shows the conflict instead of overwriting (412 from If-Match)');
  await shot(page, 'editor-conflict');
  await page.getByRole('button', { name: 'Load their version' }).click();
  await page.getByText('Saved as version 2').waitFor();
  check((await page.locator('.react-flow__node').count()) === 6, 'loading their version shows the 6-task graph');
  await page.locator('.react-flow__node', { hasText: 'Charge card' }).click();
  await page.waitForTimeout(300);
  await shot(page, 'editor-graph');

  // ── Run it and watch live ──────────────────────────────────────────────────────────────────
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await page.getByLabel('Input').fill('{ "orderId": "A1042" }');
  await page.getByRole('button', { name: 'Start run' }).click();
  await page.waitForURL(/\/runs\//);
  await page.getByText('Live').waitFor();
  check(true, 'run page connects to the live stream');
  await page.locator('.section--retrying').waitFor({ timeout: 8000 });
  check(true, 'a 503 from the payment provider shows the task waiting to retry');
  await page.waitForTimeout(400);
  await shot(page, 'run-live');
  await page.locator('h1', { hasText: 'Failed' }).waitFor({ timeout: 20_000 });
  check(true, 'the run ends Failed because shipping is down, without a page refresh');
  check((await page.locator('.section--succeeded').count()) === 5, 'the other five tasks succeeded (failure isolation)');
  await page.locator('.react-flow__node', { hasText: 'Book shipping' }).click();
  await page.getByText('Attempt 1: failed').waitFor();
  await shot(page, 'run-failed');

  // ── Fix the dependency, resume ─────────────────────────────────────────────────────────────
  shippingDown = false;
  const paymentsBefore = [...flakyHits.values()].reduce((a, b) => a + b, 0);
  await page.getByRole('button', { name: 'Resume run' }).click();
  await page.locator('h1', { hasText: 'Succeeded' }).waitFor({ timeout: 15_000 });
  check(true, 'resume re-runs only the failed task and the run succeeds');
  check([...flakyHits.values()].reduce((a, b) => a + b, 0) === paymentsBefore, 'the card was NOT charged again on resume');
  await page.locator('.react-flow__node', { hasText: 'Build summary' }).click();
  await page.getByText('"paid": 24.5').waitFor();
  check(true, 'task output is shown after the run finishes');
  await shot(page, 'run-succeeded');

  // ── The list shows the latest run ─────────────────────────────────────────────────────────
  await page.goto(`${WEB}/workflows`);
  await page.getByRole('link', { name: 'Order fulfilment' }).waitFor();
  await shot(page, 'workflows-list');

  // ── Credentials: write-only secrets ────────────────────────────────────────────────────────
  const PAY_TOKEN = `sk_test_${randomUUID().replaceAll('-', '')}`;
  await page.getByRole('link', { name: 'Credentials' }).click();
  await page.getByText('No credentials yet').waitFor();
  await page.getByRole('button', { name: 'New credential' }).click();
  await page.getByRole('button', { name: 'Save credential' }).click();
  await page.getByText('Give the credential a name').waitFor();
  check(true, 'the credential form validates with the shared schema before sending');
  await page.getByLabel('Name', { exact: true }).fill('Payments key');
  await page.getByLabel('Token', { exact: true }).fill(PAY_TOKEN);
  await page.getByRole('button', { name: 'Save credential' }).click();
  await page.getByRole('cell', { name: 'Payments key', exact: true }).waitFor();
  check(!(await page.content()).includes(PAY_TOKEN), 'the saved credential is listed by name and hint; the secret is nowhere on the page');
  await shot(page, 'credentials');
  await page.getByRole('button', { name: 'Replace Payments key' }).click();
  await page.waitForTimeout(150);
  await shot(page, 'credential-replace');
  await page.keyboard.press('Escape');

  // ── Use it in a task ───────────────────────────────────────────────────────────────────────
  await page.getByRole('link', { name: 'Workflows', exact: true }).click();
  await page.getByRole('link', { name: 'Order fulfilment' }).click();
  await page.locator('.react-flow__node', { hasText: 'Charge card' }).click();
  await page.getByLabel('Credential', { exact: true }).selectOption({ label: 'Payments key' });
  await page.getByText('Adds Authorization: Bearer').waitFor();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Saved as version 3').waitFor();
  check(true, 'choosing a credential on an HTTP task and saving creates version 3');

  // ── Triggers: schedule ─────────────────────────────────────────────────────────────────────
  await page.getByRole('link', { name: 'Triggers' }).click();
  await page.getByLabel('When', { exact: true }).fill('0 25 * * *');
  await page.locator('.field__error', { hasText: 'hour' }).waitFor();
  check(await page.getByRole('button', { name: 'Turn on schedule' }).isDisabled(), 'an impossible cron is explained, and the schedule cannot be saved');
  await page.getByRole('button', { name: 'Weekdays at 09:00' }).click();
  check((await page.locator('.trigger__times li').count()) === 3, 'the schedule previews its next three runs in the chosen time zone');
  await page.getByRole('button', { name: 'Turn on schedule' }).click();
  await page.getByText('Active. Next run').waitFor();
  check(true, 'turning the schedule on shows when it runs next');

  // ── Triggers: webhook ──────────────────────────────────────────────────────────────────────
  await page.getByRole('button', { name: 'Create webhook' }).click();
  await page.getByText('Copy the signing secret now').waitFor();
  const hookUrl = await page.locator('.copy-field__value').first().innerText();
  const secret = await page.locator('.secret-reveal .copy-field__value').innerText();
  check(secret.startsWith('whsec_') && hookUrl.includes('/api/hooks/'), 'creating a webhook shows its URL and, once, its signing secret');
  await page.locator('.trigger__help summary').click();
  await shot(page, 'triggers');

  const body = JSON.stringify({ orderId: 'B2001' });
  const t = Math.floor(Date.now() / 1000);
  const deliver = (sig: string) =>
    fetch(hookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'flowforge-signature': sig, 'idempotency-key': 'order-B2001' }, body });
  const goodSig = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  const forged = await deliver(`t=${t},v1=${createHmac('sha256', 'whsec_guess').update(`${t}.${body}`).digest('hex')}`);
  check(forged.status === 401, 'a request signed with the wrong secret is refused (401)');
  const first = await deliver(goodSig);
  const retry = await deliver(goodSig);
  const firstRun = ((await first.json()) as { runId: string }).runId;
  check(first.status === 202 && retry.status === 200 && ((await retry.json()) as { runId: string }).runId === firstRun, 'a signed delivery starts a run; its retry returns the same run');

  await page.reload();
  await page.getByText('Active. Signed requests').waitFor();
  check(!(await page.content()).includes(secret), 'after a reload the secret is gone for good (GET never returns it)');

  await page.goto(`${WEB}/runs/${firstRun}`);
  await page.locator('h1', { hasText: 'Succeeded' }).waitFor({ timeout: 15_000 });
  check((await page.locator('.run__facts').innerText()).includes('Webhook'), 'the run page says the run was started by the webhook');
  check(lastPaymentAuth === `Bearer ${PAY_TOKEN}`, 'the payment request carried the credential as a bearer token');
  await page.locator('.react-flow__node', { hasText: 'Fetch order' }).click();
  await page.getByText('"B2001"').first().waitFor();
  await shot(page, 'run-webhook');

  // ── Mobile ─────────────────────────────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await shot(page, 'mobile-workflows');
  await page.getByRole('link', { name: 'Order fulfilment' }).click();
  await page.getByRole('link', { name: 'Runs' }).click();
  await page.locator('.register__run').first().click();
  await page.locator('h1', { hasText: 'Succeeded' }).waitFor();
  await shot(page, 'mobile-run');

  // ── Keyboard focus is visible ──────────────────────────────────────────────────────────────
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${WEB}/workflows`);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await shot(page, 'focus-visible');

  // ── Sign out ───────────────────────────────────────────────────────────────────────────────
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL('**/sign-in');
  await page.goto(`${WEB}/workflows`);
  await page.waitForURL('**/sign-in');
  check(true, 'after signing out, protected pages redirect to sign in (refresh cookie revoked)');

  // ── Phase 8: code splitting and sign-in limits ──────────────────────────────────────────────
  const fresh = await context.newPage();
  const requested: string[] = [];
  fresh.on('request', (r) => requested.push(r.url()));
  await fresh.goto(`${WEB}/sign-in`);
  await fresh.getByRole('button', { name: 'Sign in' }).waitFor();
  const editorCode = requested.filter((u) => /xyflow|WorkflowPage|RunPage/.test(u));
  check(editorCode.length === 0, `the sign-in page does not download the editor (React Flow loads with the first workflow page)${editorCode.length ? ': ' + editorCode.join(', ') : ''}`);
  const target = `locked-${randomUUID().slice(0, 8)}@example.com`;
  for (let i = 0; i < 6; i++) {
    await fresh.getByLabel('Email').fill(target);
    await fresh.getByLabel('Password').fill('not-the-password');
    await fresh.getByRole('button', { name: 'Sign in' }).click();
    await fresh.locator('[role=alert]').waitFor();
  }
  await fresh.getByText(/Too many failed sign-in attempts for this account\. Try again in \d+ (seconds|minutes?)\./).waitFor();
  check(true, 'after 5 wrong passwords the account is paused, and the page says for how long');
  await shot(fresh, 'sign-in-rate-limited');
  await fresh.close();

  const relevant = consoleErrors.filter((e) => !/Failed to load resource: the server responded with a status of (401|412|400|429)/.test(e));
  check(relevant.length === 0, `no unexpected console errors${relevant.length ? `: ${relevant.join(' | ')}` : ''}`);
  console.log(`\nAll checks passed. Screenshots in ${shots}/`);
} catch (err) {
  await shot(page, 'FAILURE').catch(() => {});
  console.error(err);
  console.error('console errors:', consoleErrors);
  process.exitCode = 1;
} finally {
  await browser.close();
  fake.close();
}

async function apiLogin(): Promise<string> {
  const res = await fetch(`${WEB}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  return ((await res.json()) as { accessToken: string }).accessToken;
}
async function api(path: string, token: string, opts: { method?: string; body?: unknown; ifMatch?: number } = {}): Promise<any> {
  const res = await fetch(`${WEB}${path}`, {
    method: opts.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  if (!res.ok) throw new Error(`${opts.method ?? 'GET'} ${path} → ${res.status} ${await res.text()}`);
  return res.json();
}
