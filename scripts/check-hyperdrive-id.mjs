// Dừng deploy sớm với thông báo rõ ràng nếu wrangler.jsonc vẫn còn Hyperdrive id giả.
// Dùng: node scripts/check-hyperdrive-id.mjs <staging|production>
import { readFileSync } from 'node:fs'

const target = process.argv[2]
// Bỏ comment `//` ở đầu dòng và dấu phẩy cuối rồi parse JSON
const raw = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'))
const section = target === 'production' ? config : config.env?.[target]
const id = section?.hyperdrive?.find((h) => h.binding === 'HYPERDRIVE')?.id

if (!id || /^0+$/.test(id)) {
  console.error(
    `Hyperdrive id for "${target}" is not configured in wrangler.jsonc. See docs/deploy.md.`,
  )
  process.exit(1)
}
console.log(`Hyperdrive id for ${target}: ${id}`)
