import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A fake "third-party API" for tests. Records every hit so tests can assert how many times a
 * side-effecting request was really sent (the at-least-once question).
 *   GET  /users/:id          → JSON user
 *   GET  /slow?ms=300&tag=x  → responds after a delay; records start/end times per tag
 *   GET  /status/:code       → responds with that status
 *   POST /echo               → echoes JSON body + selected headers
 *   GET  /big                → 2 MiB body
 *   GET  /flaky?key=k&fail=2&status=503  → fails the first `fail` calls for that key, then 200
 *   GET  /switch/:name       → 500 while `broken` contains name, else 200 (tests "fix" a dependency)
 *   GET  /rate-limited?key=k → first call 429 with Retry-After: 1, then 200
 */
export interface FakeApi {
  url: string;
  hits: Map<string, number>;
  /** Idempotency-Key header of every request, per path. */
  keys: Map<string, string[]>;
  broken: Set<string>;
  timings: Map<string, { start: number; end: number }>;
  close(): Promise<void>;
}

export async function startFakeApi(): Promise<FakeApi> {
  const hits = new Map<string, number>();
  const keys = new Map<string, string[]>();
  const broken = new Set<string>();
  const counters = new Map<string, number>();
  const timings = new Map<string, { start: number; end: number }>();

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1);
    keys.set(url.pathname, [...(keys.get(url.pathname) ?? []), String(req.headers['idempotency-key'])]);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    const user = /^\/users\/(\w+)$/.exec(url.pathname);
    if (user) return json(200, { id: user[1], name: `User ${user[1]}`, email: `${user[1]}@example.com` });

    if (url.pathname === '/slow') {
      const tag = url.searchParams.get('tag') ?? 'slow';
      const start = Date.now();
      await new Promise((r) => setTimeout(r, Number(url.searchParams.get('ms') ?? 100)));
      if (res.destroyed) return;
      timings.set(tag, { start, end: Date.now() });
      return json(200, { tag });
    }

    const status = /^\/status\/(\d{3})$/.exec(url.pathname);
    if (status) return json(Number(status[1]), { error: `status ${status[1]}` });

    if (url.pathname === '/echo') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return json(200, { body: JSON.parse(raw || 'null'), idempotencyKey: req.headers['idempotency-key'], auth: req.headers.authorization });
    }

    if (url.pathname === '/flaky') {
      const key = url.searchParams.get('key') ?? 'default';
      const n = (counters.get(key) ?? 0) + 1;
      counters.set(key, n);
      if (n <= Number(url.searchParams.get('fail') ?? 1)) return json(Number(url.searchParams.get('status') ?? 503), { attempt: n });
      return json(200, { attempt: n });
    }

    const sw = /^\/switch\/(\w+)$/.exec(url.pathname);
    if (sw) return broken.has(sw[1]!) ? json(500, { broken: sw[1] }) : json(200, { ok: sw[1] });

    if (url.pathname === '/rate-limited') {
      const key = `rl:${url.searchParams.get('key')}`;
      const n = (counters.get(key) ?? 0) + 1;
      counters.set(key, n);
      if (n === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        return res.end('{"error":"slow down"}');
      }
      return json(200, { attempt: n });
    }

    if (url.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('x'.repeat(2 * 1024 * 1024));
    }

    json(404, { error: 'not found' });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    keys,
    broken,
    timings,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
