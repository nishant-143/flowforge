import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyId, SecretBox } from '../src/lib/secret-box.js';

const key = () => randomBytes(32);

describe('SecretBox (AES-256-GCM)', () => {
  const box = new SecretBox(key());

  it('round-trips, and the sealed form does not contain the plaintext', () => {
    const sealed = box.seal('sk_live_abc123', 'credential:1:alice');
    expect(sealed).not.toContain('sk_live_abc123');
    expect(sealed.split('.')).toHaveLength(5);
    expect(box.open(sealed, 'credential:1:alice')).toBe('sk_live_abc123');
  });

  it('uses a fresh IV every time: the same secret never encrypts to the same bytes', () => {
    const a = box.seal('same', 'aad');
    const b = box.seal('same', 'aad');
    expect(a).not.toBe(b);
    expect(a.split('.')[2]).not.toBe(b.split('.')[2]);
  });

  it('detects any modification of ciphertext, tag or IV (integrity, not just secrecy)', () => {
    const parts = box.seal('top secret', 'aad').split('.');
    for (const index of [2, 3, 4]) {
      const tampered = [...parts];
      const bytes = Buffer.from(tampered[index]!, 'base64url');
      bytes[0]! ^= 0x01; // flip one bit
      tampered[index] = bytes.toString('base64url');
      expect(() => box.open(tampered.join('.'), 'aad'), `part ${index}`).toThrow(/Could not decrypt/);
    }
  });

  it('binds a value to its row: ciphertext copied into another row (different AAD) does not open', () => {
    const alices = box.seal('alice-token', 'credential:A:alice');
    expect(() => box.open(alices, 'credential:B:mallory')).toThrow(/Could not decrypt/);
  });

  it('rotation: old keys still decrypt, new values use the current key, and stale values are flagged', () => {
    const oldKey = key();
    const before = new SecretBox(oldKey).seal('v', 'aad');
    const rotated = new SecretBox(key(), [oldKey]);
    expect(rotated.open(before, 'aad')).toBe('v');
    expect(rotated.needsRotation(before)).toBe(true);
    expect(rotated.needsRotation(rotated.seal('v', 'aad'))).toBe(false);
  });

  it('names the missing key instead of failing mysteriously after a rotation that forgot the old key', () => {
    const oldKey = key();
    const sealed = new SecretBox(oldKey).seal('v', 'aad');
    expect(() => new SecretBox(key()).open(sealed, 'aad')).toThrow(new RegExp(`unknown key ${keyId(oldKey)}`));
  });

  it('refuses keys that are not 256 bits', () => {
    expect(() => new SecretBox(randomBytes(16))).toThrow(/32 bytes/);
  });
});
