import type { Access, CollectionConfig, FieldAccess } from 'payload'

/**
 * Platform administrators. Payload is used only for their sign-in; it holds no client content.
 * Clients never get Payload accounts: they use API credentials (rag_credentials).
 */

export const PLATFORM_ADMIN_ROLE = 'platform-admin'

const roleOf = (user: unknown) => (user as { role?: string } | null)?.role
const isPlatformAdmin: Access = ({ req: { user } }) => roleOf(user) === PLATFORM_ADMIN_ROLE
const isPlatformAdminField: FieldAccess = ({ req: { user } }) => roleOf(user) === PLATFORM_ADMIN_ROLE

export const Users: CollectionConfig = {
  slug: 'users',
  admin: { useAsTitle: 'email' },
  auth: {
    tokenExpiration: 2 * 60 * 60,
    maxLoginAttempts: 5,
    lockTime: 15 * 60 * 1000,
    cookies: { sameSite: 'Strict', secure: process.env.NODE_ENV === 'production' },
  },
  // The first user is created through Payload's create-first-user screen, which runs before anyone has a role.
  access: {
    admin: ({ req: { user } }) => roleOf(user) === PLATFORM_ADMIN_ROLE,
    read: isPlatformAdmin,
    create: isPlatformAdmin,
    update: isPlatformAdmin,
    delete: isPlatformAdmin,
    unlock: isPlatformAdmin,
  },
  fields: [
    { name: 'name', type: 'text', maxLength: 200 },
    {
      name: 'role',
      type: 'select',
      required: true,
      defaultValue: PLATFORM_ADMIN_ROLE,
      options: [{ label: 'Platform admin', value: PLATFORM_ADMIN_ROLE }],
      saveToJWT: true,
      access: { create: isPlatformAdminField, update: isPlatformAdminField },
    },
  ],
}
