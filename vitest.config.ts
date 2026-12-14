import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

const require = createRequire(import.meta.url)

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
        bindings: {
          APP_ENV: 'test',
          APP_URL: 'http://app.test',
          WEB_APP_URL: '',
          MOBILE_APP_URL: '',
          MOBILE_PASSWORD_RESET_URL: '',
          MOBILE_BILLING_RETURN_URL: 'https://api.memora.test/v1/billing/vnpay/mobile-redirect',
          JWT_SECRET: 'test-secret',
          // Có key để đi qua nhánh gọi Gemini thật; test/fakes.ts chặn request đó.
          LLM_API_KEY: 'test-llm-key',
          // Có key để đi qua nhánh gọi Resend thật; test/fakes.ts chặn request đó.
          RESEND_API_KEY: 'test-resend-key',
          EMAIL_FROM: 'Memora Test <test@memora.local>',
          GOOGLE_CLIENT_ID: 'test-google-client-id',
          GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
          // Test tự ký dữ liệu VNPay bằng secret này (test/billing.test.ts)
          VNPAY_TMN_CODE: 'TESTTMN1',
          VNPAY_HASH_SECRET: 'test-vnpay-secret',
          // Có khoảng trắng và chữ hoa để test cách tách danh sách
          ADMIN_EMAILS: 'boss@memora.test, Second-Boss@memora.test',
        },
      },
    }),
  ],
  resolve: {
    alias: {
      // Export "import" của pg-protocol trỏ tới file ESM `.js` trong package CommonJS; module
      // runner của vitest không load được (wrangler/esbuild thì được). Dùng bản CJS khi test.
      'pg-protocol': require.resolve('pg-protocol'),
      // Tương tự: export mặc định của pg-cloudflare là file rỗng, bản thật nằm sau condition `workerd`.
      'pg-cloudflare': join(
        dirname(require.resolve('pg-cloudflare/package.json')),
        'dist/index.js',
      ),
    },
  },
  test: {
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/setup.ts'],
    // Test đầu tiên của mỗi file phải khởi động worker và băm PBKDF2 (100k vòng) khi đăng ký,
    // trong lúc nhiều file chạy song song → vượt mặc định 5s.
    testTimeout: 20_000,
  },
})
