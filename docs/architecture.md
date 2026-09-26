# Memora API — Kiến trúc

Stack: **Hono** trên **Cloudflare Workers**, **PostgreSQL** (Neon / Supabase / self-host đều được) kết nối qua **Hyperdrive**, ORM **Drizzle**, validate bằng **zod**, test bằng **Vitest** (`@cloudflare/vitest-pool-workers`).

Lộ trình chức năng: [features.md](features.md).

---

## 1. Quyết định kỹ thuật

| Vấn đề                     | Chọn                                                                                                      | Lý do                                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Kết nối Postgres từ Worker | Hyperdrive + `postgres` (postgres.js)                                                                     | Worker không giữ connection pool lâu dài; Hyperdrive pool + cache phía Cloudflare. Tạo client **mỗi request** trong middleware.    |
| ORM / migration            | Drizzle + `drizzle-kit`                                                                                   | Nhẹ, chạy tốt trên Workers. Migration chạy từ local / CI (`drizzle-kit migrate`), **không** chạy trong Worker.                     |
| Hash mật khẩu              | PBKDF2-SHA256 qua `crypto.subtle` (100k iterations, salt 16 bytes)                                        | bcrypt/argon2 thuần JS quá tốn CPU trên Workers; Workers giới hạn PBKDF2 tối đa 100.000 iterations.                                |
| Auth                       | Access JWT (15 phút, `hono/jwt`) + refresh token (30 ngày, lưu **hash** trong DB, rotate mỗi lần refresh) | Cả hai đặt trong cookie `httpOnly; Secure; SameSite=Lax`. Frontend proxy `/api/*` về API nên cùng origin, không cần CORS phức tạp. |
| Validate                   | `@hono/zod-validator` (có thể nâng lên `@hono/zod-openapi` để sinh OpenAPI cho frontend)                  | Hai repo tách riêng nên không dùng Hono RPC trực tiếp được; OpenAPI → `openapi-typescript` sinh type cho frontend.                 |
| Rate limit                 | Workers Rate Limiting binding cho auth; quota AI đếm theo ngày từ bảng `ai_generation_logs`               | Không cần Redis.                                                                                                                   |
| LLM                        | Gọi Gemini / OpenAI bằng `fetch`, structured output (JSON schema), parse lại bằng zod                     | Không phụ thuộc SDK Node. API key để trong `wrangler secret`.                                                                      |
| Job định kỳ                | Cron Triggers (`scheduled` handler) cho job nhẹ; **huấn luyện HLR chạy bằng Node trong Github Actions**   | Train gradient descent trên dataset Duolingo (hàng triệu dòng) vượt giới hạn CPU của Worker.                                       |
| Code SRS                   | `src/srs/*` là TypeScript thuần, không import gì của Workers/Hono                                         | Dùng chung cho Worker (dự đoán) và script Node (train / evaluate).                                                                 |

## 2. Cấu trúc thư mục

```
memora-api/
├─ src/
│  ├─ index.ts              # export default { fetch: app.fetch, scheduled }
│  ├─ app.ts                # khởi tạo Hono, mount routes, error handler
│  ├─ env.ts                # type Bindings (HYPERDRIVE, JWT_SECRET, LLM_API_KEY, RATE_LIMITER…)
│  ├─ middlewares/          # db.ts, auth.ts, rate-limit.ts, error.ts
│  ├─ routes/               # auth, users, decks, cards, study, reviews, ai, stats
│  ├─ services/             # business logic, route chỉ gọi service
│  ├─ db/
│  │  ├─ schema.ts
│  │  └─ client.ts
│  ├─ srs/                  # sm2.ts, hlr.ts, features.ts, scheduler.ts (pure TS)
│  ├─ ai/                   # llm-client.ts, prompts.ts, schemas.ts
│  └─ jobs/                 # daily.ts (cron)
├─ scripts/                 # chạy bằng Node/tsx: seed, import-duolingo, train-hlr, evaluate, ab-report
├─ drizzle/                 # migration SQL
├─ test/
├─ drizzle.config.ts
└─ wrangler.jsonc
```

## 3. Database (PostgreSQL)

| Bảng                 | Cột chính                                                                                                                                  | Index / ràng buộc                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `users`              | id uuid, email, password_hash, name, timezone, level, daily_new_limit, ab_group (`sm2`\|`adaptive`), created_at                            | unique(lower(email))                                        |
| `refresh_tokens`     | id, user_id, token_hash, expires_at, revoked_at                                                                                            | index(user_id)                                              |
| `decks`              | id, user_id, title, description, language, card_count, created_at, updated_at                                                              | index(user_id, updated_at); `pg_trgm` trên title cho search |
| `cards`              | id, deck_id, word, word_normalized, meaning, ipa, part_of_speech, example, created_at, updated_at                                          | unique(deck_id, word_normalized) — chống trùng              |
| `study_progress`     | user_id, card_id (PK kép), ease_factor, interval_days, repetitions, half_life, review_count, lapse_count, streak, last_reviewed_at, due_at | index(user_id, due_at)                                      |
| `review_logs`        | id bigserial, user_id, card_id, reviewed_at, recalled bool, response_ms, delta_days, algorithm, predicted_p, model_version                 | index(user_id, reviewed_at), index(card_id)                 |
| `word_difficulty`    | word, language (PK kép), score 1–10, model, created_at                                                                                     |                                                             |
| `ai_generation_logs` | id, user_id, type, input_hash, status, tokens_in, tokens_out, latency_ms, created_at                                                       | index(user_id, created_at) — đếm quota                      |
| `ai_cache`           | input_hash (PK), type, response jsonb, created_at                                                                                          |                                                             |
| `model_weights`      | id, version, weights jsonb, metrics jsonb (auc, mae), trained_at, is_active                                                                | partial unique(is_active) where is_active                   |

Ghi chú: `due_at` được tính và ghi **ngay khi user ôn thẻ**, nên danh sách đến hạn chỉ là `WHERE user_id = $1 AND due_at <= now()`. Không cần job tính lại mỗi ngày cho mọi thẻ; cron chỉ cần khi đổi version model (tính lại `due_at`) và để chốt thống kê streak.

## 4. Danh sách endpoint

Prefix `/v1`. Tất cả trừ `auth/*` đều cần access token.

| Chức năng | Method & path                                                                        | Mô tả                                                                           |
| --------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| F1        | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `POST /auth/refresh` | Đặt / xóa / rotate cookie                                                       |
| F1, F2    | `GET /me` (F1), `PATCH /me`, `POST /me/password` (F2)                                | Hồ sơ cá nhân                                                                   |
| F3        | `GET /decks?page&limit&q&sort`                                                       | Phân trang, tìm kiếm, lọc                                                       |
| F3        | `POST /decks`, `GET/PATCH/DELETE /decks/:id`                                         | Kiểm tra `deck.user_id = user.id`, trả 404 nếu không phải chủ                   |
| F4        | `GET /decks/:id/cards`, `POST /decks/:id/cards` (1 hoặc nhiều thẻ)                   | Bulk insert, `ON CONFLICT DO NOTHING` + trả danh sách từ bị trùng               |
| F4        | `PATCH/DELETE /cards/:id`                                                            |                                                                                 |
| F4        | `POST /decks/:id/cards/import`                                                       | multipart CSV (`word,meaning,ipa,pos,example`), trả preview lỗi theo dòng       |
| F5        | `GET /decks/:id/study`                                                               | Thẻ cho phiên học (ưu tiên đến hạn → mới)                                       |
| F5        | `POST /reviews`                                                                      | `{cardId, recalled, responseMs}` → ghi `review_logs`, cập nhật `study_progress` |
| F6        | `POST /ai/autofill`                                                                  | `{word}` → nghĩa, IPA, loại từ, ví dụ                                           |
| F6        | `POST /ai/text-to-deck`                                                              | `{text, level}` → danh sách từ khó + nội dung thẻ (chưa lưu)                    |
| F6        | `POST /ai/difficulty`                                                                | Chấm độ khó, cache `word_difficulty`                                            |
| F5        | `GET /reviews/due?limit`, `GET /reviews/due/count`                                   | Review today + badge số thẻ đến hạn                                             |
| F9        | `GET /stats/overview`                                                                | Số từ đã học, tỉ lệ ghi nhớ, streak                                             |
| F9        | `GET /stats/timeline?range=30d`, `GET /stats/forgetting-curve`                       | Dữ liệu biểu đồ                                                                 |
| F9        | `GET /cards/:id/recall`                                                              | Xác suất nhớ hiện tại của thẻ                                                   |
