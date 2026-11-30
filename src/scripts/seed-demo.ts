import { createHash } from 'node:crypto'

import { issueCredential } from '../rag/credentials/service'
import { getPool } from '../rag/db/pool'
import { audit } from '../rag/db/repositories/audit'
import { insertClient } from '../rag/db/repositories/clients'
import { getPlanByCode } from '../rag/db/repositories/plans'
import { insertWebsite } from '../rag/db/repositories/websites'
import { ensureWebsiteSource } from '../rag/db/repositories/crawl'
import { upsertWebsiteDocument } from '../rag/db/repositories/documents'
import { insertOverride } from '../rag/db/repositories/verifications'
import { withPlatformTx, withProjectTx } from '../rag/db/tx'
import { createAdminContext, createProjectContext, type AdminContext } from '../rag/tenancy/context'
import { generateVerificationToken } from '../rag/verification/coverage'

/**
 * Two demo clients with realistic pages, for trying the dashboard locally: Northwind Outdoor with two websites (its
 * shop and its help centre) and Harbor Bakery with one (v1 Phase 8, v2 Phase 3):
 *
 *   npm run seed:demo
 *
 * Their sites use the reserved .example domain, so no crawl is queued; the pages are stored directly as crawled
 * documents and indexed by the worker (`npm run worker`) with the configured embedding model. Run again any time:
 * existing demo clients and websites are kept and their pages refreshed. New API keys are printed once, on first creation only.
 * Local development only.
 */

type Page = { path: string; title: string; body: string }

type DemoSite = { name: string; site: string; origin: string; pages: Page[] }

const NORTHWIND_HELP: DemoSite = {
  name: 'Northwind Help Center (demo)',
  site: 'https://help.northwind-outdoor.example/',
  origin: 'https://help.northwind-outdoor.example',
  pages: [
    {
      path: '/tents/pitching',
      title: 'Pitching your tent',
      body: '# Pitching your tent\n\n1. Lay the footprint flat with the logo facing up.\n2. Clip the inner tent to the colour-coded poles.\n3. Throw the fly over and match the coloured corners.\n4. Peg the corners at 45 degrees, then tension the guy lines.\n\nPractise once at home before your first trip.',
    },
    {
      path: '/tents/repairs',
      title: 'Tent repairs',
      body: '# Tent repairs\n\nSmall holes in the fly can be patched with the repair kit in the stuff sack. Broken pole sections are replaced free of charge under the 10-year warranty; send a photo to warranty@northwind-outdoor.example. Seam sealing is available in our Portland store for $25.',
    },
  ],
}

const SITES: DemoSite[] = [
  {
    name: 'Northwind Outdoor (demo)',
    site: 'https://northwind-outdoor.example/',
    origin: 'https://shop.northwind-outdoor.example',
    pages: [
      {
        path: '/shipping',
        title: 'Shipping and delivery',
        body: '# Shipping and delivery\n\n## Delivery times\n\nStandard delivery takes 3 to 5 business days within the country. Express delivery takes 1 business day if you order before 2 pm.\n\n## Costs\n\n- Standard delivery is free on orders over $75, otherwise $6.95.\n- Express delivery costs $19.\n\n## Tracking\n\nEvery order gets a tracking link by email as soon as it leaves our warehouse in Portland.',
      },
      {
        path: '/returns',
        title: 'Returns and exchanges',
        body: '# Returns and exchanges\n\nYou can return unused items within 60 days of delivery for a full refund. Worn footwear can be returned within 30 days if it was only used indoors.\n\n## How to return\n\n1. Start a return from your account page.\n2. Print the prepaid label.\n3. Drop the parcel at any post office.\n\nRefunds reach your card within 5 business days after we receive the parcel.',
      },
      {
        path: '/products/trailhead-2-tent',
        title: 'Trailhead 2 tent',
        body: '# Trailhead 2 tent\n\nA two-person, three-season backpacking tent.\n\n| Spec | Value |\n| --- | --- |\nPacked weight | 1.6 kg\nFloor area | 2.8 m²\nPeak height | 105 cm\nPoles | DAC aluminium\n\nThe Trailhead 2 has two doors and two vestibules, and pitches in under 4 minutes. It comes with a 10-year warranty against manufacturing defects.',
      },
      {
        path: '/warranty',
        title: 'Warranty',
        body: '# Warranty\n\nAll tents carry a 10-year warranty and all backpacks a lifetime warranty against defects in materials and workmanship. The warranty does not cover normal wear, UV damage or accidents. To make a claim, email warranty@northwind-outdoor.example with your order number and photos.',
      },
      {
        path: '/stores',
        title: 'Our stores',
        body: '# Our stores\n\nVisit us in Portland (1200 River St, open daily 9 am to 7 pm) or Seattle (88 Pine Ave, open Monday to Saturday 10 am to 6 pm). Both stores offer free tent pitching demos every Saturday morning.',
      },
    ],
  },
  {
    name: 'Harbor Bakery (demo)',
    site: 'https://harbor-bakery.example/',
    origin: 'https://www.harbor-bakery.example',
    pages: [
      {
        path: '/menu',
        title: 'Menu',
        body: '# Menu\n\n## Breads\n\n- Country sourdough: $8\n- Seeded rye: $9\n- Baguette: $4\n\n## Pastries\n\n- Butter croissant: $3.75\n- Almond croissant: $4.50\n- Cardamom bun: $4.25\n\nAll breads are baked fresh every morning from 5 am.',
      },
      {
        path: '/allergens',
        title: 'Allergens',
        body: '# Allergens\n\nOur kitchen handles wheat, milk, eggs, sesame and tree nuts, so we cannot guarantee any item is free from these allergens. The country sourdough and the baguette are vegan. We do not offer gluten-free bread.',
      },
      {
        path: '/hours',
        title: 'Opening hours',
        body: '# Opening hours\n\nThe bakery on Harbor Street is open Tuesday to Sunday from 7 am to 3 pm and closed on Mondays. On public holidays we open from 8 am to 1 pm.',
      },
      {
        path: '/orders',
        title: 'Custom orders',
        body: '# Custom orders\n\nWe bake celebration cakes and large bread orders with at least 48 hours notice. Cakes start at $45 for a 6-inch cake that serves 8. Orders can be placed by phone or in the shop and are paid in full when ordering.',
      },
    ],
  },
]

const DEMOS: { client: string; plan: string; sites: DemoSite[] }[] = [
  { client: 'Northwind Outdoor (demo)', plan: 'growth', sites: [SITES[0]!, NORTHWIND_HELP] },
  { client: 'Harbor Bakery (demo)', plan: 'starter', sites: [SITES[1]!] },
]

async function main() {
  const admin = createAdminContext({ actor: { type: 'system', job: 'seed-demo' }, meta: { requestId: 'seed-demo', ip: null } })
  for (const group of DEMOS) {
    const clientId = await withPlatformTx(admin, async (db) => {
      const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM rag_clients WHERE name = $1 AND deleted_at IS NULL`, [group.client])
      if (rows[0]) return rows[0].client_id
      const plan = await getPlanByCode(db, group.plan)
      if (!plan) throw new Error(`plan ${group.plan} is missing`)
      const client = await insertClient(db, { name: group.client, companyName: group.client.replace(' (demo)', ''), planId: plan.id }, 'active')
      await audit(db, { action: 'client.create', targetType: 'client', targetId: client.clientId, details: { name: group.client, seeded: true } })
      return client.clientId
    })
    console.log(`\n${group.client}  (client ID ${clientId})`)
    for (const demo of group.sites) await seedSite(admin, clientId, demo)
  }
  console.log('\nRun `npm run worker` to index the pages, then open the dashboard.')
  await getPool().end()
}

async function seedSite(admin: AdminContext, clientId: string, demo: DemoSite): Promise<void> {
  const host = new URL(demo.site).hostname
  const created = await withPlatformTx(admin, async (db) => {
    const { rows } = await db.query<{ project_id: string }>(`SELECT project_id FROM rag_websites WHERE website_url = $1 AND deleted_at IS NULL`, [demo.site])
    if (rows[0]) return { projectId: rows[0].project_id, keys: null }
    const website = await insertWebsite(db, { clientId, name: demo.name, websiteUrl: demo.site, websiteHost: host, allowedOrigins: [demo.origin], quotaMonthlyRequests: 500 })
    await ensureWebsiteSource(db, website.projectId)
    await audit(db, { action: 'website.create', targetType: 'website', targetId: website.projectId, projectId: website.projectId, details: { clientId, name: demo.name, seeded: true } })
    // Reserved .example domains can't hold a verification record: the demo websites are vouched for by override.
    const reason = 'Demo website on a reserved .example domain (seed:demo)'
    await insertOverride(db, website.projectId, { host, token: generateVerificationToken(), reason, createdBy: 'system:seed-demo' })
    await audit(db, { action: 'verification.override', targetType: 'website', targetId: website.projectId, projectId: website.projectId, details: { host, reason } })
    const secret = await issueCredential(db, { projectId: website.projectId, kind: 'secret', label: 'Demo secret key' })
    const publishable = await issueCredential(db, { projectId: website.projectId, kind: 'publishable', label: 'Demo widget key' })
    return { projectId: website.projectId, keys: { secret: secret.token, publishable: publishable.token } }
  })

  const ctx = createProjectContext({ projectId: created.projectId, actor: { type: 'system', job: 'seed-demo' }, scopes: [], meta: { requestId: 'seed-demo', ip: null } })
  await withProjectTx(ctx, async (db) => {
    const sourceId = await ensureWebsiteSource(db, created.projectId)
    // A finished crawl, so the crawler screen has history to show.
    const job = await db.query<{ id: string }>(
      `INSERT INTO rag_crawl_jobs (project_id, kind, state, seed_url, max_pages, max_depth, total, processed, robots_status, started_at, finished_at, created_by, dispatch_requested_at)
       VALUES ($1, 'initial', 'completed', $2, 500, 5, $3, $3, 200, now() - interval '5 minutes', now(), 'system:seed-demo', NULL) RETURNING id::text`,
      [created.projectId, demo.site, demo.pages.length],
    )
    for (const page of demo.pages) {
      const url = new URL(page.path, demo.site).toString()
      const saved = await upsertWebsiteDocument(db, {
        sourceId,
        normalizedUrl: url,
        sourceUrl: url,
        title: page.title,
        language: 'en',
        body: page.body,
        metadata: { seeded: true },
        contentHash: createHash('sha256').update(`${page.title}\n${page.body}`).digest(),
        etag: null,
        lastModified: null,
        crawlJobId: job.rows[0]!.id,
      })
      await db.query(
        `INSERT INTO rag_crawl_urls (project_id, crawl_job_id, url, depth, discovered_from, status, http_status, document_id)
         VALUES ($1, $2, $3, 0, 'sitemap', 'done', 200, $4) ON CONFLICT DO NOTHING`,
        [created.projectId, job.rows[0]!.id, url, saved.id],
      )
    }
  })

  console.log(`  ${demo.name}\n    website ID: ${created.projectId}\n    pages: ${demo.pages.length} (indexed by the worker)`)
  if (created.keys) {
    console.log(`    secret key (shown once):      ${created.keys.secret}`)
    console.log(`    publishable key (shown once): ${created.keys.publishable}  (allowed origin ${demo.origin})`)
  } else {
    console.log('    already existed: pages refreshed, no new keys issued')
  }
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err)
  await getPool().end()
  process.exit(1)
})
