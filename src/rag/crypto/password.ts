import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/**
 * Client login passwords (ADR-066). scrypt (RFC 7914) from Node's crypto: N = 2^15, r = 8, p = 1, a 16-byte random
 * salt and a 32-byte key, stored as `scrypt$15$8$1$<salt>$<key>` (base64url). The parameters travel with the hash, so
 * the cost can be raised later: a login whose hash uses other parameters is re-hashed at its next sign-in.
 *
 * Passwords are NFKC-normalised first, so the same password typed on another keyboard or system still matches.
 */

const LOG_N = 15
const R = 8
const P = 1
const KEY_BYTES = 32
const SALT_BYTES = 16
// 128 · N · r bytes is 32 MiB at these parameters, Node's default cap; leave headroom.
const MAX_MEM = 64 * 1024 * 1024

export const PASSWORD_MIN = 12
export const PASSWORD_MAX = 200

const HASH_RE = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{16,64})\$([A-Za-z0-9_-]{32,128})$/

function derive(password: string, salt: Buffer, logN: number, r: number, p: number, keyLen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, keyLen, { N: 2 ** logN, r, p, maxmem: MAX_MEM }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const key = await derive(password, salt, LOG_N, R, P, KEY_BYTES)
  return `scrypt$${LOG_N}$${R}$${P}$${salt.toString('base64url')}$${key.toString('base64url')}`
}

/** False for a wrong password and for anything that isn't a hash this module wrote (never throws for bad input). */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const m = HASH_RE.exec(stored)
  if (!m) return false
  const [logN, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])]
  // Bounds keep a tampered row from asking for gigabytes of memory.
  if (logN < 10 || logN > 20 || r < 1 || r > 32 || p < 1 || p > 4) return false
  const expected = Buffer.from(m[5]!, 'base64url')
  const key = await derive(password, Buffer.from(m[4]!, 'base64url'), logN, r, p, expected.length)
  return timingSafeEqual(key, expected)
}

/** True when the hash was made with other parameters than today's, so it should be replaced at the next sign-in. */
export const needsRehash = (stored: string) => !stored.startsWith(`scrypt$${LOG_N}$${R}$${P}$`)

let dummy: Promise<string> | undefined

/**
 * Spends the same time as checking a real password, for sign-ins with an unknown email address or a locked or
 * disabled login, so response times don't tell which addresses have a login.
 */
export async function burnPasswordCheck(password: string): Promise<void> {
  dummy ??= hashPassword(randomBytes(18).toString('base64url'))
  await verifyPassword(password, await dummy)
}

/** Why a new password isn't acceptable, or null. Length is what matters (NIST SP 800-63B); no composition rules. */
export function passwordProblem(password: string, email: string): string | null {
  const length = [...password.normalize('NFKC')].length
  if (length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`
  if (length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`
  if (password.trim().toLowerCase() === email.toLowerCase()) return 'The password must not be the email address.'
  if (/^(.)\1+$/u.test(password)) return 'The password must not be one repeated character.'
  return null
}
