import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signatures, in the scheme Stripe popularised:
 *
 *   FlowForge-Signature: t=1765432100,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
 *
 *   v1 = hex( HMAC-SHA256( secret, "<t>.<raw request body>" ) )
 *
 * What each part buys:
 *   HMAC         only someone with the secret can produce v1, and any change to the body changes it
 *   raw body     we sign BYTES. Re-serialising parsed JSON can reorder keys or change whitespace, and
 *                then a genuine request fails verification.
 *   t (signed)   the timestamp is inside the MAC, so an attacker can't refresh an old request's t.
 *                Requests outside the tolerance window are rejected: a captured request is only
 *                replayable for a few minutes (and the receiver dedupes those too; see webhooks.ts).
 *   v1           the version lets the scheme change later; several v1= entries let a sender sign with
 *                two secrets during a rotation.
 */
export const SIGNATURE_HEADER = 'flowforge-signature';

export function newWebhookSecret(): string {
  // A recognisable prefix lets secret scanners (GitHub, GitGuardian) spot one pasted into a public repo.
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

export function signPayload(secret: string, rawBody: Buffer | string, timestamp: number): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export type VerifyResult =
  | { ok: true; signature: string }
  | { ok: false; reason: 'missing' | 'malformed' | 'expired' | 'mismatch'; message: string };

export function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSeconds: number,
  toleranceSeconds: number,
): VerifyResult {
  if (!header) return { ok: false, reason: 'missing', message: 'Add a FlowForge-Signature header. See the webhook settings for how to sign requests.' };

  let timestamp: number | undefined;
  const candidates: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v && /^\d{1,12}$/.test(v)) timestamp = Number(v);
    if (k === 'v1' && v && /^[0-9a-f]{64}$/.test(v)) candidates.push(v);
  }
  if (timestamp === undefined || candidates.length === 0) {
    return { ok: false, reason: 'malformed', message: 'FlowForge-Signature must look like t=<unix seconds>,v1=<hex HMAC-SHA256>.' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'expired', message: `The signature timestamp is more than ${toleranceSeconds} s from the server's clock. Sign each request when you send it.` };
  }

  const expected = Buffer.from(createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex'), 'hex');
  // timingSafeEqual: a normal === stops at the first different byte, so response time reveals how many leading
  // bytes were right; an attacker could recover a valid MAC byte by byte. Lengths are equal (64 hex chars).
  const match = candidates.find((c) => timingSafeEqual(Buffer.from(c, 'hex'), expected));
  if (!match) return { ok: false, reason: 'mismatch', message: 'The signature does not match. Sign the exact bytes you send, with the current secret.' };
  return { ok: true, signature: match };
}
