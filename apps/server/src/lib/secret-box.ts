import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Authenticated encryption for secrets at rest (credentials, webhook signing secrets).
 *
 *   sealed = "v1.<keyId>.<iv>.<ciphertext>.<tag>"   (base64url parts)
 *
 * AES-256-GCM gives CONFIDENTIALITY (can't read it) and INTEGRITY (can't change it unnoticed): the
 * 16-byte auth tag is a MAC over the ciphertext and the "additional authenticated data" (AAD).
 *
 * AAD is not encrypted but is bound into the tag. We pass something like "credential:<id>:<ownerId>",
 * so a ciphertext only opens in the row it was written for. Without it, someone with write access to
 * the database (but not the key) could copy the ciphertext of THEIR credential into YOUR row… or, more
 * realistically, swap your credential's ciphertext into a workflow they control. With AAD, that fails.
 *
 * The 12-byte IV (nonce) is random per encryption and must NEVER repeat under the same key: GCM with a
 * reused nonce leaks the XOR of the two plaintexts and lets an attacker forge tags. Random 96-bit nonces
 * are safe for ~2^32 encryptions per key, far beyond what a credentials table sees.
 *
 * Key rotation: the keyId (a short fingerprint of the key) says which key sealed a value. Old keys stay
 * in the ring for decryption only; `needsRotation` tells callers to re-seal with the current key.
 */
export class SecretBox {
  private readonly keys = new Map<string, Buffer>();
  private readonly currentId: string;

  constructor(currentKey: Buffer, previousKeys: Buffer[] = []) {
    for (const key of [currentKey, ...previousKeys]) {
      if (key.length !== 32) throw new Error('Encryption keys must be exactly 32 bytes (AES-256)');
      this.keys.set(keyId(key), key);
    }
    this.currentId = keyId(currentKey);
  }

  /** Accepts base64 keys as found in environment variables. */
  static fromBase64(current: string, previous: string[] = []): SecretBox {
    return new SecretBox(Buffer.from(current, 'base64'), previous.map((k) => Buffer.from(k, 'base64')));
  }

  seal(plaintext: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.currentId)!, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return ['v1', this.currentId, b64(iv), b64(ciphertext), b64(cipher.getAuthTag())].join('.');
  }

  open(sealed: string, aad: string): string {
    const [version, id, iv, ciphertext, tag] = sealed.split('.');
    if (version !== 'v1' || !id || !iv || ciphertext === undefined || !tag) throw new SecretBoxError('Malformed sealed value');
    const key = this.keys.get(id);
    if (!key) throw new SecretBoxError(`Sealed with unknown key ${id}; add it to CREDENTIALS_PREVIOUS_KEYS`);
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      // Node's message ("Unsupported state or unable to authenticate data") hides WHICH check failed, and so do we:
      // telling an attacker "the tag was fine but the AAD wasn't" would help them.
      throw new SecretBoxError('Could not decrypt: wrong key, wrong row, or the value was modified');
    }
  }

  needsRotation(sealed: string): boolean {
    return sealed.split('.')[1] !== this.currentId;
  }
}

export class SecretBoxError extends Error {
  override name = 'SecretBoxError';
}

const b64 = (buf: Buffer) => buf.toString('base64url');

/** A fingerprint, not the key: 8 hex chars of SHA-256. Can't be reversed into a 256-bit random key. */
export const keyId = (key: Buffer) => createHash('sha256').update(key).digest('hex').slice(0, 8);
