import { getCoreEnv } from '../config/env'
import type { KeyRing } from './aead'
import { derivePepper } from './credentialHash'

/** Process-wide key material, derived from the validated environment. Never logged, never sent to a client. */

const peppers = new Map<number, Buffer>()

export function getPepper(version: number): Buffer {
  let pepper = peppers.get(version)
  if (!pepper) {
    pepper = derivePepper(Buffer.from(getCoreEnv().RAG_MASTER_SECRET, 'base64'), version)
    peppers.set(version, pepper)
  }
  return pepper
}

export function getKeyRing(): KeyRing {
  const env = getCoreEnv()
  return { current: env.RAG_ENCRYPTION_KEY, previous: env.RAG_ENCRYPTION_KEY_PREVIOUS }
}
