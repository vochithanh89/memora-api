import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

try {
  process.loadEnvFile('.env')
} catch {
  // CI truyền TEST_DATABASE_URL qua biến môi trường
}

// Test chạy trên DB riêng, không đụng DB dev: trỏ Hyperdrive local sang TEST_DATABASE_URL.
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/memora_test'
process.env.TEST_DATABASE_URL = testDatabaseUrl
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = testDatabaseUrl

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: { APP_ENV: 'test', JWT_SECRET: 'test-secret', LLM_API_KEY: '' },
      },
    }),
  ],
  test: {
    globalSetup: ['./test/global-setup.ts'],
  },
})
