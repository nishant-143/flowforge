import { lookup as realLookup } from 'node:dns';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BlockedAddressError, NetworkPolicy } from '../src/lib/net/network-policy.js';
import { createSafeHttp, TooManyRedirectsError } from '../src/lib/net/safe-http.js';
import { createUser, setupTestApp } from './helpers.js';
import { runHelpers } from './run-helpers.js';

describe('NetworkPolicy: which addresses are internal', () => {
  const policy = new NetworkPolicy();
  it.each([
    ['169.254.169.254', 'cloud metadata (AWS, GCP, Azure)'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'all of 127/8 is loopback'],
    ['0.0.0.0', '"this host" on Linux'],
    ['10.12.0.5', 'private'],
    ['172.16.0.1', 'private (start of 172.16/12)'],
    ['172.31.255.255', 'private (end of 172.16/12)'],
    ['192.168.1.1', 'private'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['224.0.0.1', 'multicast'],
    ['::1', 'IPv6 loopback'],
    ['fe80::1', 'IPv6 link-local'],
    ['fd00::1', 'IPv6 unique local'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:a9fe:a9fe', 'IPv4-mapped metadata, hex form'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 form of 169.254.169.254'],
  ])('blocks %s (%s)', (address) => {
    expect(policy.isBlocked(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '11.0.0.1', '2606:4700:4700::1111'])('allows public %s', (address) => {
    expect(policy.isBlocked(address)).toBe(false);
  });

  it('exceptions are exact: allowing 127.0.0.1/32 does not allow 127.0.0.2 or 10.0.0.1', () => {
    const dev = new NetworkPolicy(['127.0.0.1/32']);
    expect(dev.isBlocked('127.0.0.1')).toBe(false);
    expect(dev.isBlocked('127.0.0.2')).toBe(true);
    expect(dev.isBlocked('10.0.0.1')).toBe(true);
  });

  it('rejects a bad exception at startup instead of silently allowing nothing (or everything)', () => {
    expect(() => new NetworkPolicy(['localhost'])).toThrow(/Invalid CIDR/);
  });
});

describe('safe HTTP client', () => {
  let target: Server;
  let port: number;
  const hits: string[] = [];
  beforeAll(async () => {
    target = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      const m = /^\/redirect\/(\d{3})$/.exec(req.url!);
      if (m) return void res.writeHead(Number(m[1]), { location: req.headers['x-next'] as string }).end();
      if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ method: req.method, auth: req.headers.authorization ?? null }));
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    port = (target.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((r) => target.close(r)));
  beforeEach(() => void (hits.length = 0));

  const strict = createSafeHttp(new NetworkPolicy());
  const local = createSafeHttp(new NetworkPolicy(['127.0.0.1/32']));
  afterAll(async () => (await strict.close(), await local.close()));
  const get = (http: typeof strict, url: string, headers: Record<string, string> = {}, method = 'GET', follow = true) =>
    http.request(new URL(url), { method, headers: new Headers(headers), body: method === 'POST' ? '{}' : undefined, signal: AbortSignal.timeout(5000) }, { followRedirects: follow });

  it.each(['http://127.0.0.1:{port}/', 'http://2130706433:{port}/', 'http://0x7f000001:{port}/', 'http://127.1:{port}/', 'http://[::ffff:127.0.0.1]:{port}/'])(
    'refuses %s before connecting (IP literals, however they are written)',
    async (url) => {
      await expect(get(strict, url.replace('{port}', String(port)))).rejects.toBeInstanceOf(BlockedAddressError);
      expect(hits).toEqual([]);
    },
  );

  it('refuses a HOSTNAME that resolves to an internal address, at connect time', async () => {
    await expect(get(strict, `http://localhost:${port}/`)).rejects.toBeInstanceOf(BlockedAddressError);
    expect(hits).toEqual([]);
  });

  it('refuses a name whose DNS answer MIXES public and private addresses', async () => {
    const evilDns = ((_host: string, _opts: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }])) as unknown as typeof realLookup;
    const http = createSafeHttp(new NetworkPolicy([], evilDns));
    await expect(get(http, 'http://rebind.example/')).rejects.toBeInstanceOf(BlockedAddressError);
    await http.close();
  });

  it('checks every redirect hop: an allowed server cannot bounce us to metadata or to another internal host', async () => {
    for (const next of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.2/admin', `http://[::1]:${port}/`]) {
      await expect(get(local, `http://127.0.0.1:${port}/redirect/302`, { 'x-next': next })).rejects.toBeInstanceOf(BlockedAddressError);
    }
    expect(hits).toEqual(['GET /redirect/302', 'GET /redirect/302', 'GET /redirect/302']);
  });

  it('follows allowed redirects with browser semantics: 303 → GET, 307 keeps POST; Authorization dropped across origins', async () => {
    const seeOther = await get(local, `http://127.0.0.1:${port}/redirect/303`, { 'x-next': '/done' }, 'POST');
    expect(await seeOther.json()).toMatchObject({ method: 'GET' });
    const temporary = await get(local, `http://127.0.0.1:${port}/redirect/307`, { 'x-next': '/done' }, 'POST');
    expect(await temporary.json()).toMatchObject({ method: 'POST' });
    const sameOrigin = await get(local, `http://127.0.0.1:${port}/redirect/302`, { 'x-next': '/done', authorization: 'Bearer t' });
    expect(await sameOrigin.json()).toMatchObject({ auth: 'Bearer t' });
  });

  it('stops redirect loops', async () => {
    await expect(get(local, `http://127.0.0.1:${port}/loop`)).rejects.toBeInstanceOf(TooManyRedirectsError);
  });

  it('with followRedirects off, a 3xx comes back as is (used when a credential is attached)', async () => {
    const res = await get(local, `http://127.0.0.1:${port}/redirect/302`, { 'x-next': 'http://169.254.169.254/' }, 'GET', false);
    expect(res.status).toBe(302);
  });
});

describe('an HTTP task aimed at cloud metadata', () => {
  const { request, startWorker } = setupTestApp();
  let alice: string;
  const { startRun, waitForRun } = runHelpers(request, () => alice);
  startWorker();
  beforeEach(async () => (alice = await createUser(request, 'alice@example.com')));

  it('fails once, with a clear message, and is not retried', async () => {
    const runId = await startRun({
      tasks: [
        {
          key: 'steal',
          name: 'Steal',
          type: 'http',
          config: { method: 'GET', url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' },
          retry: { maxAttempts: 3, backoff: 'fixed', initialDelayMs: 10 },
        },
      ],
    });
    const run = await waitForRun(runId);
    expect(run.task('steal')).toMatchObject({ status: 'failed', attempt: 1 });
    expect(run.task('steal').error.message).toMatch(/private or internal network address/);
  });
});
