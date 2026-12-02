import { createHmac, randomBytes } from 'node:crypto'

import { getPortalTokenKey } from '../crypto/keys'

/**
 * Client dashboard tokens (ADR-066): 32 random bytes, base64url, behind a prefix that says what they are.
 * - `rag_cs_…` a session, held in the dashboard's httpOnly cookie and sent to the backend by the dashboard's server.
 * - `rag_cl_…` a single-use invitation or password-reset link, shown once to whoever created it.
 * Only an HMAC of each is stored, so a copy of the database can't be used to sign in.
 */

export const SESSION_TOKEN_RE = /^rag_cs_[A-Za-z0-9_-]{43}$/
export const LINK_TOKEN_RE = /^rag_cl_[A-Za-z0-9_-]{43}$/

export const newSessionToken = () => `rag_cs_${randomBytes(32).toString('base64url')}`
export const newLinkToken = () => `rag_cl_${randomBytes(32).toString('base64url')}`

export const hashPortalToken = (token: string): Buffer => createHmac('sha256', getPortalTokenKey()).update(token, 'utf8').digest()
