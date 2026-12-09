/**
 * Load test: how many runs per second does the stack sustain, and where does time go?
 *
 *   npm run dev:api   (with RATE_LIMITS_ENABLED=false — one user starting hundreds of runs IS a runaway script)
 *   start 1..N workers
 *   npx tsx --env-file=../../.env load/load-test.ts [runs=300] [concurrency=25]
 *
 * Each run has 10 tasks: a fan-out/fan-in (start → 8 transforms in parallel → join), or with SHAPE=chain the same
 * tasks in a line. Runs are started through the
 * public API (as users would); timings are then read from Postgres (created/started/finished per run and
 * per task), so measuring doesn't add load to the system being measured.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const API = process.env.LOAD_API ?? 'http://localhost:4000';
const RUNS = Number(process.argv[2] ?? 300);
const CONCURRENCY = Number(process.argv[3] ?? 25);

async function call(path: string, init: RequestInit & { token?: string } = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.token && { authorization: `Bearer ${init.token}` }), ...init.headers },
  });
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} → ${res.status} ${await res.text()}`);
  return res.json() as Promise<any>;
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const summary = (label: string, xs: number[]) =>
  `${label.padEnd(30)} p50 ${pct(xs, 50).toFixed(0).padStart(6)} ms   p95 ${pct(xs, 95).toFixed(0).padStart(6)} ms   p99 ${pct(xs, 99).toFixed(0).padStart(6)} ms   max ${Math.max(...xs).toFixed(0).padStart(6)} ms`;

const { accessToken: token } = await call('/api/auth/register', {
  method: 'POST',
  body: JSON.stringify({ email: `load-${randomUUID().slice(0, 8)}@example.com`, password: 'load-test-password', name: 'Load' }),
});
const branches = Array.from({ length: 8 }, (_, i) => ({
  key: `t${i}`,
  name: `Transform ${i}`,
  type: 'transform',
  dependsOn: ['start'],
  config: { expression: `{ "branch": ${i}, "total": $sum(input.items) * ${i + 1} }` },
}));
// SHAPE=fanout (default): start → 8 parallel transforms → join. Up to 8 tasks of one run are active at once.
// SHAPE=chain: the same 10 tasks in a line. Only ONE task per run is ever active: no contention on the run row.
const SHAPE = process.env.SHAPE ?? 'fanout';
const definition = {
  tasks: [
    { key: 'start', name: 'Start', type: 'log', config: { message: 'run {{ input.n }}' } },
    ...(SHAPE === 'chain' ? branches.map((b, i) => ({ ...b, dependsOn: [i === 0 ? 'start' : `t${i - 1}`] })) : branches),
    { key: 'join', name: 'Join', type: 'log', dependsOn: SHAPE === 'chain' ? ['t7'] : branches.map((b) => b.key), config: { message: 'done {{ tasks.t7.output.total }}' } },
  ],
};
const { workflow } = await call('/api/workflows', { method: 'POST', token, body: JSON.stringify({ name: 'Load test', definition }) });

// ── Start RUNS runs, at most CONCURRENCY requests in flight ───────────────────────────────────
const postLatency: number[] = [];
const runIds: string[] = [];
let next = 0;
const t0 = performance.now();
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < RUNS) {
      const n = next++;
      const started = performance.now();
      const { run } = await call(`/api/workflows/${workflow.id}/runs`, { method: 'POST', token, body: JSON.stringify({ input: { n, items: [1, 2, 3, 4] } }) });
      postLatency.push(performance.now() - started);
      runIds.push(run.id);
    }
  }),
);
const submitSeconds = (performance.now() - t0) / 1000;

// ── Wait for completion, reading Postgres directly ────────────────────────────────────────────
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
for (;;) {
  const { rows } = await db.query(`SELECT count(*) FILTER (WHERE finished_at IS NULL) AS open, count(*) FILTER (WHERE status <> 'succeeded' AND finished_at IS NOT NULL) AS bad FROM workflow_runs WHERE workflow_id = $1`, [workflow.id]);
  if (Number(rows[0].open) === 0) {
    if (Number(rows[0].bad) > 0) console.warn(`⚠ ${rows[0].bad} runs did not succeed`);
    break;
  }
  await new Promise((r) => setTimeout(r, 250));
}
const { rows: runs } = await db.query(
  `SELECT extract(epoch FROM created_at) * 1000 AS created, extract(epoch FROM finished_at) * 1000 AS finished FROM workflow_runs WHERE workflow_id = $1`,
  [workflow.id],
);
const { rows: waits } = await db.query(
  `SELECT extract(epoch FROM (t.started_at - t.queued_at)) * 1000 AS queue_wait, extract(epoch FROM (t.finished_at - t.started_at)) * 1000 AS exec
     FROM task_runs t JOIN workflow_runs r ON r.id = t.run_id WHERE r.workflow_id = $1`,
  [workflow.id],
);
await db.end();

const first = Math.min(...runs.map((r) => Number(r.created)));
const last = Math.max(...runs.map((r) => Number(r.finished)));
const wall = (last - first) / 1000;
console.log(`\n${RUNS} runs × 10 tasks (${SHAPE}), ${CONCURRENCY} concurrent submitters`);
console.log(`submitted in ${submitSeconds.toFixed(1)} s; all finished ${wall.toFixed(1)} s after the first was created`);
console.log(`throughput: ${(RUNS / wall).toFixed(1)} runs/s, ${((RUNS * 10) / wall).toFixed(0)} tasks/s\n`);
console.log(summary('POST /runs latency', postLatency));
console.log(summary('run: created → finished', runs.map((r) => Number(r.finished) - Number(r.created))));
console.log(summary('task: queued → started (wait)', waits.map((w) => Number(w.queue_wait))));
console.log(summary('task: started → finished (exec)', waits.map((w) => Number(w.exec))));
