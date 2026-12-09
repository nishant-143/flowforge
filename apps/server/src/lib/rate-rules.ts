import type { RateRule } from './rate-limit.js';

/**
 * One rule per threat, each keyed by what the attacker can't cheaply change.
 *
 *   loginIp       credential stuffing: one IP trying MANY accounts          → key: IP
 *   loginAccount  brute force: MANY IPs (a botnet) trying ONE account       → key: email,
 *                 charged only on a WRONG password. Charging every attempt would let anyone lock a
 *                 victim out by typing their email 5 times (a denial of service on that account).
 *   register      fake-account farms                                         → key: IP
 *   refresh       a stuck or malicious client hammering /refresh            → key: IP
 *   startRun      runaway scripts starting runs in a loop                   → key: user id
 *   webhook       a sender (or a leaked secret) flooding one webhook        → key: trigger id
 */
export const RATE_RULES = {
  loginIp: { name: 'login-ip', capacity: 20, refillPerSecond: 20 / 60 },
  loginAccount: { name: 'login-account', capacity: 5, refillPerSecond: 5 / (15 * 60) },
  // 20/hour, not 5: an office or campus shares ONE public IP (NAT), and colleagues signing up together are
  // not a farm. A real farm needs many IPs, which is where CAPTCHAs and email verification take over.
  register: { name: 'register', capacity: 20, refillPerSecond: 20 / 3600 },
  refresh: { name: 'refresh', capacity: 30, refillPerSecond: 1 },
  startRun: { name: 'start-run', capacity: 30, refillPerSecond: 1 },
  webhook: { name: 'webhook', capacity: 50, refillPerSecond: 10 },
} satisfies Record<string, RateRule>;
