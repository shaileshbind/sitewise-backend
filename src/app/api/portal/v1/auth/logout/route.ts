import { portalRoute } from '@/rag/http/portalRoute'
import { logout } from '@/rag/portal/auth'

/** Ends this session on the platform, so a copied cookie stops working too. */
export const POST = portalRoute('auth.logout', async ({ client }) => {
  await logout(client)
  return { ok: true }
})
