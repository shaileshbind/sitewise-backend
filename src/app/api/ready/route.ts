import { checkReadiness } from '@/rag/ops/readiness'

/** Readiness: database reachable, migrations applied, pgvector present, and row-level security actually enforced. */
export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  const report = await checkReadiness()
  // Check names and pass/fail only; details go to the server log.
  return Response.json(
    { status: report.ok ? 'ready' : 'not_ready', checks: Object.fromEntries(report.checks.map((c) => [c.name, c.ok])) },
    { status: report.ok ? 200 : 503, headers: { 'cache-control': 'no-store' } },
  )
}
