import { revoke } from '@/rag/credentials/service'
import { withPlatformTx } from '@/rag/db/tx'
import { adminRoute } from '@/rag/http/adminRoute'
import { credentialIdParam, parseParams } from '@/rag/http/params'

/** Immediate: the next request with this credential is refused. */
export const POST = adminRoute<{ credentialId: string }>('credentials.revoke', async ({ params, admin }) => {
  const { credentialId } = parseParams(credentialIdParam, params)
  return { credential: await withPlatformTx(admin, (db) => revoke(db, credentialId)) }
})
