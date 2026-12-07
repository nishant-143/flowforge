import { z } from 'zod';

/**
 * A credential is a secret that tasks use to authenticate, stored encrypted and never returned by the
 * API. Three shapes cover most HTTP APIs:
 *   bearer  Authorization: Bearer <token>          (OAuth access tokens, most SaaS APIs)
 *   header  <any header name>: <value>             (X-API-Key and friends)
 *   basic   Authorization: Basic base64(user:pass) (older APIs, some webhooks)
 */
export const CREDENTIAL_TYPES = ['bearer', 'header', 'basic'] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

const name = z.string().trim().min(1, 'Give the credential a name').max(120);
const secretText = (label: string) => z.string().min(1, `Enter the ${label}`).max(8192);

// RFC 9110 token characters. Blocks spaces, colons and CR/LF (header injection).
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie']);

export const CredentialInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer'), name, token: secretText('token') }),
  z.object({
    type: z.literal('header'),
    name,
    headerName: z
      .string()
      .trim()
      .min(1, 'Enter the header name')
      .max(100)
      .regex(HEADER_NAME, 'Header names can contain letters, digits and - only')
      .refine((h) => !FORBIDDEN_HEADERS.has(h.toLowerCase()), 'That header is set by the HTTP client and cannot be a credential'),
    value: secretText('value'),
  }),
  z.object({
    type: z.literal('basic'),
    name,
    // RFC 7617: the user-id cannot contain a colon (it separates user from password).
    username: z.string().min(1, 'Enter the username').max(512).refine((u) => !u.includes(':'), 'Usernames cannot contain a colon'),
    password: secretText('password'),
  }),
]);
export type CredentialInput = z.infer<typeof CredentialInputSchema>;

/** The secret part of a credential — what gets encrypted. Everything else is metadata. */
export type CredentialSecret =
  | { type: 'bearer'; token: string }
  | { type: 'header'; headerName: string; value: string }
  | { type: 'basic'; username: string; password: string };
