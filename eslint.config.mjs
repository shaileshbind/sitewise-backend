import nextVitals from 'eslint-config-next/core-web-vitals'
import nextTs from 'eslint-config-next/typescript'

const eslintConfig = [
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  },
  {
    // Tenant isolation: the platform-wide (cross-project) transaction is only for admin and worker code.
    // The client-facing search API must never reach it.
    files: ['src/app/api/v1/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: '@/rag/db/tx', importNames: ['withPlatformTx'], message: 'Client-facing routes must use withProjectTx.' }] },
      ],
    },
  },
  {
    // The client dashboard (ADR-066) works in client scope and, per website, in that website's project scope.
    files: ['src/app/api/portal/**/*.ts', 'src/rag/portal/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: '@/rag/db/tx', importNames: ['withPlatformTx'], message: 'Client dashboard code must use withClientTx or withClientWebsite.' },
            { name: '../db/tx', importNames: ['withPlatformTx'], message: 'Client dashboard code must use withClientTx or withClientWebsite.' },
            { name: '@/rag/http/adminRoute', message: 'Client dashboard routes use portalRoute.' },
          ],
        },
      ],
    },
  },
  { ignores: ['.next/', 'src/migrations/', 'src/payload-types.ts', 'src/app/(payload)/'] },
]

export default eslintConfig
