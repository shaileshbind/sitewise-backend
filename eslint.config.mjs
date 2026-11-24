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
  { ignores: ['.next/', 'src/migrations/', 'src/payload-types.ts', 'src/app/(payload)/'] },
]

export default eslintConfig
