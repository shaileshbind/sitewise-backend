import { adminRoute } from '@/rag/http/adminRoute'

/** The signed-in administrator; the dashboard uses it to check its session. */
export const GET = adminRoute('me', async ({ admin }) => ({ admin: admin.actor }))
