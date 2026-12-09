import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF (server-side request forgery) defence for user-controlled URLs.
 *
 * An HTTP task lets users make OUR servers send requests. Without a policy, they can aim at things only
 * our servers can reach:
 *   http://169.254.169.254/latest/meta-data/iam/…   cloud metadata → temporary cloud credentials
 *   http://10.0.3.7:6379/                           internal Redis, Postgres, admin panels
 *   http://localhost:4000/                          our own API, from inside the trust boundary
 *
 * Two checks, because neither alone is enough:
 *   1. IP literals in the URL (http://127.0.0.1/) are checked directly: Node never calls the DNS
 *      lookup hook for them (we measured: undici connected to 127.0.0.1 without asking).
 *   2. Hostnames are checked INSIDE the connection's own DNS lookup (`lookup` below). The address we
 *      check is the address we connect to, so DNS rebinding (resolve to 1.2.3.4 when checked, to
 *      127.0.0.1 a millisecond later when connecting) has no gap to exploit.
 */

/** Ranges no workflow should reach. IANA special-purpose registries, plus cloud-metadata favourites. */
const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8], //        "this network"; 0.0.0.0 reaches localhost on Linux
  ['10.0.0.0', 8], //       private (RFC 1918)
  ['100.64.0.0', 10], //    carrier-grade NAT, also used inside some clouds
  ['127.0.0.0', 8], //      loopback
  ['169.254.0.0', 16], //   link-local: AWS/GCP/Azure metadata live at 169.254.169.254
  ['172.16.0.0', 12], //    private
  ['192.0.0.0', 24], //     IETF protocol assignments
  ['192.0.2.0', 24], //     documentation
  ['192.168.0.0', 16], //   private
  ['198.18.0.0', 15], //    benchmarking
  ['198.51.100.0', 24], //  documentation
  ['203.0.113.0', 24], //   documentation
  ['224.0.0.0', 4], //      multicast
  ['240.0.0.0', 4], //      reserved, includes 255.255.255.255
];
const BLOCKED_V6: [string, number][] = [
  ['::', 128], //           unspecified
  ['::1', 128], //          loopback
  ['64:ff9b::', 96], //     NAT64: embeds an IPv4 address, e.g. 64:ff9b::a9fe:a9fe = 169.254.169.254
  ['2001:db8::', 32], //    documentation
  ['2002::', 16], //        6to4: also embeds IPv4
  ['fc00::', 7], //         unique local (the IPv6 "private" range)
  ['fe80::', 10], //        link-local
  ['ff00::', 8], //         multicast
  // IPv4-mapped (::ffff:127.0.0.1) needs no entry: BlockList checks it against the IPv4 rules.
];

export class BlockedAddressError extends Error {
  override name = 'BlockedAddressError';
  readonly code = 'EBLOCKED';
  constructor(
    readonly host: string,
    readonly address: string,
  ) {
    super(`${host} resolves to ${address}, a private or internal network address. Tasks can only call public addresses: use the service's public URL.`);
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

export class NetworkPolicy {
  private readonly blocked = new BlockList();
  private readonly allowed = new BlockList();

  /** `allowedCidrs`: exceptions, e.g. "127.0.0.0/8,::1/128" for local development and tests. Never in production. */
  constructor(
    allowedCidrs: readonly string[] = [],
    /** Injectable for tests, to simulate DNS answers we can't get from a real resolver. */
    private readonly resolve: typeof dnsLookup = dnsLookup,
  ) {
    for (const [net, prefix] of BLOCKED_V4) this.blocked.addSubnet(net, prefix, 'ipv4');
    for (const [net, prefix] of BLOCKED_V6) this.blocked.addSubnet(net, prefix, 'ipv6');
    for (const cidr of allowedCidrs) {
      const [net, prefix] = cidr.split('/');
      const family = isIP(net ?? '');
      if (!family || !prefix) throw new Error(`Invalid CIDR in HTTP_TASK_ALLOWED_CIDRS: ${cidr}`);
      this.allowed.addSubnet(net!, Number(prefix), family === 6 ? 'ipv6' : 'ipv4');
    }
  }

  isBlocked(address: string): boolean {
    const family = isIP(address) === 6 ? 'ipv6' : 'ipv4';
    return this.blocked.check(address, family) && !this.allowed.check(address, family);
  }

  /** Check 1: a URL whose host is an IP literal. (The WHATWG URL parser has already turned 2130706433 and 0x7f.1 into 127.0.0.1.) */
  assertUrlAllowed(url: URL): void {
    const host = url.hostname.replace(/^\[|\]$/g, ''); // [::1] → ::1
    if (isIP(host) && this.isBlocked(host)) throw new BlockedAddressError(host, host);
  }

  /**
   * Check 2: a drop-in for dns.lookup, used by the HTTP client for every NEW connection. If ANY resolved
   * address is blocked we refuse the whole name: a record set of [public, private] would otherwise let the
   * connection fall through to the private one (Happy Eyeballs tries them in turn).
   */
  readonly lookup = (hostname: string, options: { all?: boolean; family?: number }, callback: LookupCallback): void => {
    this.resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      const bad = addresses.find((a) => this.isBlocked(a.address));
      if (bad) return callback(Object.assign(new BlockedAddressError(hostname, bad.address)), []);
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}
