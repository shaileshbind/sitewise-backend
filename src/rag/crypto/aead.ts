import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/**
 * Authenticated encryption for secrets we must read back, such as a CMS connector token or a client's own AI key
 * (ADR-008). AES-256-GCM with a random 96-bit IV. Stored layout: iv (12) ‖ ciphertext ‖ tag (16), with the key version
 * in a sibling column so keys can be rotated.
 *
 * The associated data binds a ciphertext to its project, table and column: a value copied into another tenant's row
 * or another field fails to decrypt.
 */

export type EncryptionKey = { version: number; key: Buffer }
export type KeyRing = { current: EncryptionKey; previous?: EncryptionKey }
export type Sealed = { ciphertext: Buffer; keyVersion: number }
export type SealContext = { projectId: string; table: string; column: string }

const IV_BYTES = 12
const TAG_BYTES = 16

const aad = (c: SealContext) => Buffer.from(`${c.projectId}|${c.table}|${c.column}`, 'utf8')

export function seal(ring: KeyRing, plaintext: string, context: SealContext): Sealed {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', ring.current.key, iv, { authTagLength: TAG_BYTES })
  cipher.setAAD(aad(context))
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return { ciphertext: Buffer.concat([iv, body, cipher.getAuthTag()]), keyVersion: ring.current.version }
}

export class DecryptionError extends Error {
  override name = 'DecryptionError'
}

export function open(ring: KeyRing, sealed: Sealed, context: SealContext): string {
  const key = [ring.current, ring.previous].find((k) => k?.version === sealed.keyVersion)
  if (!key) throw new DecryptionError(`No key loaded for version ${sealed.keyVersion}`)
  const { ciphertext } = sealed
  if (ciphertext.length < IV_BYTES + TAG_BYTES) throw new DecryptionError('Ciphertext too short')
  const iv = ciphertext.subarray(0, IV_BYTES)
  const tag = ciphertext.subarray(ciphertext.length - TAG_BYTES)
  const body = ciphertext.subarray(IV_BYTES, ciphertext.length - TAG_BYTES)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, iv, { authTagLength: TAG_BYTES })
    decipher.setAAD(aad(context))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    throw new DecryptionError('Ciphertext failed authentication')
  }
}

/** True when a value should be re-sealed with the current key (key rotation). */
export const needsReseal = (ring: KeyRing, sealed: Sealed) => sealed.keyVersion !== ring.current.version
