import { readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import { getCoreEnv } from '../config/env'
import { audit } from '../db/repositories/audit'
import { getWebsite, updateWebsite } from '../db/repositories/websites'
import { withPlatformTx, type PlatformDb, type ProjectDb } from '../db/tx'
import { widgetConfigSchema, type WidgetConfig } from '../domain/websiteConfig'
import { ApiError } from '../http/errors'
import type { AdminContext } from '../tenancy/context'

/**
 * Widget settings and embed details for administrators (PLAN_V2 §12, §15). The built widget lives in
 * public/widget/<version>/ (immutable) and public/widget/v1/ (alias); its manifest gives the SRI hash for embed
 * snippets that pin the exact version.
 */

/** baseUrl: the backend's public origin (PUBLIC_SERVER_URL), null when not configured. */
export type WidgetEmbed = { version: string; path: string; aliasPath: string; integrity: string; baseUrl: string | null }

const manifestSchema = z.object({ version: z.string(), file: z.string(), integrity: z.string().startsWith('sha384-') })

/** The manifest written by the SDK build (sdk/scripts/build.mjs); null when no widget has been built here. */
export function readWidgetManifest(root = process.cwd()): WidgetEmbed | null {
  try {
    const m = manifestSchema.parse(JSON.parse(readFileSync(path.join(root, 'public', 'widget', 'manifest.json'), 'utf8')))
    const major = m.version.split('.')[0]
    return { version: m.version, path: `/widget/${m.version}/${m.file}`, aliasPath: `/widget/v${major}/${m.file}`, integrity: m.integrity, baseUrl: getCoreEnv().PUBLIC_SERVER_URL ?? null }
  } catch {
    return null
  }
}

export async function getWidget(admin: AdminContext, projectId: string): Promise<{ widget: WidgetConfig; embed: WidgetEmbed | null }> {
  const website = await withPlatformTx(admin, (db) => getWebsite(db, projectId))
  if (!website) throw new ApiError('not_found', 'Website not found')
  return { widget: website.widgetConfig, embed: readWidgetManifest() }
}

/** Replaces the widget settings (fields left out take their defaults). */
export async function setWidget(admin: AdminContext, projectId: string, input: z.input<typeof widgetConfigSchema>): Promise<{ widget: WidgetConfig; embed: WidgetEmbed | null }> {
  return withPlatformTx(admin, (db) => applyWidget(db, projectId, input))
}

/** Replaces the widget settings, by an administrator or (in the website's own scope) its client's users. */
export async function applyWidget(db: PlatformDb | ProjectDb, projectId: string, input: z.input<typeof widgetConfigSchema>): Promise<{ widget: WidgetConfig; embed: WidgetEmbed | null }> {
  const widget = widgetConfigSchema.parse(input)
  const before = await getWebsite(db, projectId, { forUpdate: true })
  if (!before) throw new ApiError('not_found', 'Website not found')
  if (before.status === 'pending_deletion') throw new ApiError('conflict', 'Website is scheduled for deletion; restore it first')
  const updated = (await updateWebsite(db, projectId, { widgetConfig: widget }))!
  await audit(db, { action: 'website.widget', targetType: 'website', targetId: projectId, projectId, details: { fields: Object.keys(input) } })
  return { widget: updated.widgetConfig, embed: readWidgetManifest() }
}
