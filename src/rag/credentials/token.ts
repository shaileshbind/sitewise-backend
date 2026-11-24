import { randomBytes } from 'node:crypto'

/**
 * Credential format: `rag_<kind>_<prefix>_<secret>`.
 * - kind: `sk` (secret key, server to server) or `pk` (publishable search key, browser widget)
 * - prefix: 12 lower-case base32 characters (60 bits). Not secret; used to look the credential up.
 * - secret: 32 random bytes, base64url (43 characters).
 */

export const CREDENTIAL_KINDS = { sk: 'secret', pk: 'publishable' } as const
export type CredentialKind = (typeof CREDENTIAL_KINDS)[keyof typeof CREDENTIAL_KINDS]

const KIND_CODES: Record<CredentialKind, keyof typeof CREDENTIAL_KINDS> = { secret: 'sk', publishable: 'pk' }
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
const TOKEN_RE = /^rag_(sk|pk)_([a-z2-7]{12})_([A-Za-z0-9_-]{43})$/

export type ParsedToken = { kind: CredentialKind; prefix: string; token: string }

function base32(bytes: Buffer, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) out += BASE32[bytes[i]! & 31]
  return out
}

export function generateToken(kind: CredentialKind): ParsedToken {
  const prefix = base32(randomBytes(12), 12)
  const secret = randomBytes(32).toString('base64url')
  return { kind, prefix, token: `rag_${KIND_CODES[kind]}_${prefix}_${secret}` }
}

/** Parses a bearer token; null for anything malformed. */
export function parseToken(raw: string): ParsedToken | null {
  const m = TOKEN_RE.exec(raw)
  if (!m) return null
  return { kind: CREDENTIAL_KINDS[m[1] as keyof typeof CREDENTIAL_KINDS], prefix: m[2]!, token: raw }
}

/** The non-secret part shown in the dashboard and logs, e.g. `rag_sk_abcd1234wxyz`. */
export const displayPrefix = (kind: CredentialKind, prefix: string) => `rag_${KIND_CODES[kind]}_${prefix}`
