import { z } from 'zod';

// Normalise BEFORE validating and storing: "Alice@Example.com " and "alice@example.com" are one account.
const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Invalid email address'));

// Upper bound matters: hashing a 10 MB "password" is a cheap way to burn our CPU (DoS).
const password = z.string().min(8, 'Password must be at least 8 characters').max(128);

export const RegisterSchema = z.object({ email, password, name: z.string().trim().min(1).max(100) });
export const LoginSchema = z.object({ email, password: z.string().min(1).max(128) });

export type RegisterInput = z.infer<typeof RegisterSchema>;
export type LoginInput = z.infer<typeof LoginSchema>;
