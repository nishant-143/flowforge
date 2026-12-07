import argon2 from 'argon2';

/**
 * argon2id is deliberately slow AND memory-hard (64 MiB per hash by default). An attacker who steals
 * the users table must spend that memory for every guess, which kills cheap GPU/ASIC parallelism.
 * The salt and parameters are embedded in the output string, e.g. $argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>
 * so we can raise the cost later and still verify old hashes.
 */
export const hashPassword = (password: string): Promise<string> => argon2.hash(password, { type: argon2.argon2id });

export const verifyPassword = (hash: string, password: string): Promise<boolean> => argon2.verify(hash, password);

/**
 * Used when the email doesn't exist: we still burn the same CPU time as a real verification, so an
 * attacker can't discover registered emails by measuring response time (a timing side-channel).
 */
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword('dummy-password-for-timing-equalisation');
  await argon2.verify(await dummyHash, password);
}
