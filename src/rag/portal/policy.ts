/**
 * Client dashboard limits (ADR-066). Kept apart from the services so the repository can use them without an import
 * cycle.
 */

/** A session ends after this long without a request… */
export const SESSION_IDLE_SECONDS = 2 * 3600
/** …and in any case this long after sign-in. */
export const SESSION_MAX_SECONDS = 12 * 3600
/** A session's last-seen time is written at most this often. */
export const SESSION_TOUCH_SECONDS = 60

export const INVITE_LINK_SECONDS = 72 * 3600
export const RESET_LINK_SECONDS = 24 * 3600

/** Wrong passwords in a row before a login is locked, and for how long. */
export const LOCK_AFTER_FAILURES = 5
export const LOCK_SECONDS = 15 * 60

/** Failed sign-ins (or link uses) per IP before that IP is refused for the rest of the window. */
export const FAILED_PER_IP = { limit: 10, windowSeconds: 900 }

export const MAX_USERS_PER_CLIENT = 50

/** Client statuses whose people can't sign in or use a session. */
export const LOCKED_OUT_CLIENT_STATUSES = ['suspended', 'pending_deletion'] as const
