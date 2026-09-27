# Memora API — Kiến trúc

Stack: **Hono** trên **Cloudflare Workers**, **PostgreSQL** (Neon / Supabase / self-host đều được) kết nối qua **Hyperdrive**, ORM **Drizzle**, validate bằng **zod**, test bằng **Vitest** (`@cloudflare/vitest-pool-workers`).

Lộ trình chức năng: [features.md](features.md).

---

## 1. Quyết định kỹ thuật

| Vấn đề                     | Chọn                                                                                                                          | Lý do                                                                                                                                                                                                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kết nối Postgres từ Worker | Hyperdrive + `pg` (node-postgres, `Pool` lazy)                                                                                | Worker không giữ connection pool lâu dài; Hyperdrive pool + cache phía Cloudflare. Tạo client **mỗi request** trong middleware. Không dùng postgres.js: polyfill socket của nó trên Workers ném unhandled rejection "Stream was cancelled" mỗi lần đóng kết nối.            |
| ORM / migration            | Drizzle + `drizzle-kit`                                                                                                       | Nhẹ, chạy tốt trên Workers. Migration chạy từ local / CI (`drizzle-kit migrate`), **không** chạy trong Worker.                                                                                                                                                              |
| Hash mật khẩu              | PBKDF2-SHA256 qua `crypto.subtle` (100k iterations, salt 16 bytes)                                                            | bcrypt/argon2 thuần JS quá tốn CPU trên Workers; Workers giới hạn PBKDF2 tối đa 100.000 iterations.                                                                                                                                                                         |
| Auth                       | Access JWT (15 phút, `hono/jwt`) + refresh token (30 ngày, chuỗi ngẫu nhiên, lưu **sha256** trong DB, rotate mỗi lần refresh) | Cả hai đặt trong cookie `httpOnly; Secure; SameSite=Lax; Path=/` (tên `access_token`, `refresh_token`). Frontend proxy `/api/*` về API nên cùng origin, không cần CORS. Token đã rotate bị dùng lại sau 10 giây (grace cho request song song) → thu hồi mọi phiên của user. |
| Validate                   | `@hono/zod-validator` (có thể nâng lên `@hono/zod-openapi` để sinh OpenAPI cho frontend)                                      | Hai repo tách riêng nên không dùng Hono RPC trực tiếp được; OpenAPI → `openapi-typescript` sinh type cho frontend.                                                                                                                                                          |
| Rate limit                 | Workers Rate Limiting binding cho auth; quota AI đếm theo ngày từ bảng `ai_generation_logs`                                   | Không cần Redis.                                                                                                                                                                                                                                                            |
| LLM                        | Gọi Gemini / OpenAI bằng `fetch`, structured output (JSON schema), parse lại bằng zod                                         | Không phụ thuộc SDK Node. API key để trong `wrangler secret`.                                                                                                                                                                                                               |
| Job định kỳ                | Cron Triggers (`scheduled` handler) cho job nhẹ; **huấn luyện HLR chạy bằng Node trong Github Actions**                       | Train gradient descent trên dataset Duolingo (hàng triệu dòng) vượt giới hạn CPU của Worker.                                                                                                                                                                                |
| Code SRS                   | `src/srs/*` là TypeScript thuần, không import gì của Workers/Hono                                                             | Dùng chung cho Worker (dự đoán) và script Node (train / evaluate).                                                                                                                                                                                                          |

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

| Bảng                 | Cột chính                                                                                                                                                                               | Index / ràng buộc                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `users`              | id uuid, email, password_hash (null = chỉ đăng nhập Google), email_verified_at (null = chưa xác thực), name, timezone, level, daily_new_limit, ab_group (`sm2`\|`adaptive`), created_at | unique(email) — email luôn lưu lowercase                                                            |
| `refresh_tokens`     | id, user_id, token_hash, expires_at, revoked_at, rotated_at (chỉ có khi bị thay bằng token mới, dùng cho grace / phát hiện dùng lại)                                                    | index(user_id), unique(token_hash)                                                                  |
| `email_tokens`       | id, user_id, purpose (`verify_email` 24h \| `reset_password` 1h), token_hash, expires_at, used_at, created_at                                                                           | unique(token_hash), index(user_id, purpose, created_at)                                             |
| `oauth_accounts`     | id, user_id, provider (`google`), provider_user_id (`sub`), email, created_at                                                                                                           | unique(provider, provider_user_id), index(user_id)                                                  |
| `decks`              | id, user_id, title, description, language, card_count, source_library_deck_id (null = tự tạo), created_at, updated_at                                                                   | index(user_id, updated_at), index(user_id, source_library_deck_id); `pg_trgm` trên title cho search |
| `library_decks`      | id, slug (khóa ổn định để seed lại), title, description, level (A1–C2), topic, language, card_count, sort_order                                                                         | unique(slug), index(level, sort_order)                                                              |
| `library_cards`      | id, library_deck_id, position, word, meaning, ipa, part_of_speech, example                                                                                                              | index(library_deck_id, position)                                                                    |
| `cards`              | id, deck_id, word, word_normalized, meaning, ipa, part_of_speech, example, created_at, updated_at                                                                                       | unique(deck_id, word_normalized) — chống trùng                                                      |
| `study_progress`     | user_id, card_id (PK kép), ease_factor, interval_days, repetitions, half_life, review_count, lapse_count, streak, last_reviewed_at, due_at                                              | index(user_id, due_at)                                                                              |
| `review_logs`        | id bigserial, client_review_id, user_id, card_id, reviewed_at, recalled bool, response_ms, delta_days, algorithm, predicted_p, model_version, source (`flashcard` \| `quiz`)            | index(user_id, reviewed_at), index(card_id)                                                         |
| `word_difficulty`    | word, language (PK kép), score 1–10, model, created_at                                                                                                                                  |                                                                                                     |
| `ai_generation_logs` | id, user_id, type, input_hash, status, tokens_in, tokens_out, latency_ms, created_at                                                                                                    | index(user_id, created_at) — đếm quota                                                              |
| `ai_cache`           | input_hash (PK), type, response jsonb, created_at                                                                                                                                       |                                                                                                     |
| `model_weights`      | id, version, weights jsonb, metrics jsonb (auc, mae), trained_at, is_active                                                                                                             | partial unique(is_active) where is_active                                                           |

Ghi chú: `due_at` được tính và ghi **ngay khi user ôn thẻ**, nên danh sách đến hạn chỉ là `WHERE user_id = $1 AND due_at <= now()`. Không cần job tính lại mỗi ngày cho mọi thẻ; cron chỉ cần khi đổi version model (tính lại `due_at`) và để chốt thống kê streak.

## 4. Danh sách endpoint

Prefix `/v1`. Tất cả trừ `auth/*` đều cần access token.

| Chức năng | Method & path                                                             | Mô tả                                                                                                                                               |
| --------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1        | `POST /auth/register` `{email, password, name, timezone?}` → 201 `{user}` | **Không** đặt cookie; gửi email xác thực. Rate limit theo IP. 409 `email_taken`                                                                     |
| F1        | `POST /auth/login` `{email, password}` → `{user}`                         | Đặt cookie phiên. Rate limit theo IP. 401 `invalid_credentials`, 403 `email_not_verified` (chỉ khi mật khẩu đúng)                                   |
| F1        | `POST /auth/verify-email` `{token}` → `{user}`                            | Xác thực email + đặt cookie phiên. 400 `invalid_token`                                                                                              |
| F1        | `POST /auth/resend-verification` `{email}` → 204                          | Luôn 204 (không lộ email tồn tại). Rate limit email theo IP + cooldown 60s mỗi user                                                                 |
| F1        | `POST /auth/forgot-password` `{email}` → 204                              | Luôn 204. Gửi link `/reset-password?token=…` (1 giờ)                                                                                                |
| F1        | `POST /auth/reset-password` `{token, password}` → 204                     | Đặt mật khẩu, đánh dấu email đã xác thực, thu hồi **mọi** phiên. 400 `invalid_token`                                                                |
| F1        | `GET /auth/google/start?next&tz` → 302 Google                             | Lưu state + PKCE verifier trong cookie `oauth_state` (10 phút)                                                                                      |
| F1        | `GET /auth/google/callback?code&state` → 302 `APP_URL + next`             | Lỗi → 302 `/login?error=google_failed \| google_email_unverified \| google_unavailable`                                                             |
| F1        | `POST /auth/refresh` → 204                                                | Rotate cookie. 204 không kèm cookie = grace. 401 `invalid_refresh_token` + xóa cookie                                                               |
| F1        | `POST /auth/logout` → 204                                                 | Thu hồi refresh token hiện tại, xóa cookie                                                                                                          |
| F1        | `GET /me` → `{user}`                                                      | 401 `unauthorized` khi thiếu / hết hạn access token                                                                                                 |
| F2        | `PATCH /me` `{name?, timezone?, level?, dailyNewLimit?}` → `{user}`       | `level: null` để bỏ chọn trình độ                                                                                                                   |
| F2        | `POST /me/password` `{currentPassword?, newPassword}` → 204               | Sai mật khẩu hiện tại → **400** `invalid_current_password`. Tài khoản chưa có mật khẩu (Google) không cần `currentPassword`. Thu hồi các phiên khác |

`user` trả ra gồm `id, email, name, timezone, level, dailyNewLimit, hasPassword, googleLinked, createdAt` — không bao giờ có `passwordHash` hay `abGroup`.

**Đăng nhập Google:**

- Redirect URI là `APP_URL/api/v1/auth/google/callback`, đi qua proxy của frontend nên cookie đặt đúng origin.
- id_token nhận thẳng từ token endpoint qua TLS nên không cần kiểm tra chữ ký (OIDC Core §3.1.3.7); vẫn kiểm tra `iss`, `aud`, `exp`, `email_verified`.
- Email Google trùng user có sẵn thì tự liên kết. Nếu user đó **chưa xác thực email**, mật khẩu và phiên cũ bị xóa, để chống kẻ xấu đăng ký trước bằng email của người khác (pre-account hijacking).

**Email:** gửi qua Resend (`src/lib/email.ts`); `APP_ENV=development` luôn in email ra console. Lỗi gửi email chỉ được ghi log, không làm hỏng request; người dùng bấm "gửi lại".
Lỗi validate: 400 `{ error: { code: 'validation_error', message, fields: { <field>: <message> } } }`.

| Chức năng | Method & path                                                                                                  | Mô tả                                                                                                                                                                                     |
| --------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F3        | `GET /decks?page&limit&q&sort` → `{items, total, page, limit}`                                                 | `limit` ≤ 100 (mặc định 12); `sort`: `updated` (mặc định) \| `created` \| `title`; `q` tìm trong tên (ILIKE, `%` `_` được escape)                                                         |
| F3        | `POST /decks` `{title, description?, language?}` → 201 `{deck}`                                                | `language`: mã BCP 47 (`en`, `en-GB`…), dùng chọn giọng phát âm                                                                                                                           |
| F3        | `GET/PATCH/DELETE /decks/:id`                                                                                  | Qua `getOwnedDeck()`; không phải chủ hoặc id không phải UUID → 404. Xóa cascade card / tiến độ / log                                                                                      |
| F4        | `GET /decks/:id/cards` → `{cards}`                                                                             | Toàn bộ thẻ kèm `status` (`new` \| `learning` \| `mastered`) và `dueAt` của user                                                                                                          |
| F4        | `POST /decks/:id/cards` `{word, meaning, …}` hoặc `{cards: […]}` (≤ 500) → 201 `{created, duplicates}`         | Từ trùng (không phân biệt hoa thường / khoảng trắng) bị bỏ qua và trả trong `duplicates`                                                                                                  |
| F4        | `PATCH /cards/:id` → `{card}`, `DELETE /cards/:id` → 204                                                       | Đổi thành từ đã có trong deck → 409 `card_duplicate`                                                                                                                                      |
| F4        | `POST /decks/:id/cards/import` `{csv, dryRun}` → `{rows, valid, created, maxRows}`                             | JSON chứa nội dung CSV (≤ 1 MB, ≤ 2.000 dòng); tự nhận tab và dòng tiêu đề. `dryRun: true` chỉ xem trước. 400 `import_empty` / `import_too_large`                                         |
| F5        | `GET /decks/:id/study?mode=due\|all&limit` → `{deck, cards, newRemaining}`                                     | `due`: thẻ đến hạn trước, rồi thẻ mới trong giới hạn `daily_new_limit` còn lại hôm nay (tính trên mọi deck). `all`: toàn bộ thẻ, không theo lịch                                          |
| F5        | `POST /reviews` `{cardId, recalled, responseMs, clientReviewId, source?}` → 201 `{duplicate: false, progress}` | Ghi `review_logs` + `study_progress` (SM-2) trong một transaction. Gửi lại cùng `clientReviewId` → 200 `{duplicate: true}`, không ghi lần hai. `source`: `flashcard` (mặc định) \| `quiz` |
| F5        | `GET /decks`, `GET /decks/:id` thêm `progress`                                                                 | `{ new, learning, mastered, due }` — chưa học / chưa nhớ / đã nhớ / đến hạn                                                                                                               |
| F5        | `GET /stats/overview`                                                                                          | `deckCount, totalCards, learned, mastered, new, due, totalReviews, reviewsToday, accuracy (null khi chưa ôn), streakDays` — theo `users.timezone`                                         |
| F12       | `GET /library?level&q` → `{items}`                                                                             | Bộ từ mẫu theo thứ tự A1 → C2, kèm `sampleWords` (4 từ đầu) và `addedDeckId` (deck user đã sao chép, hoặc null)                                                                           |
| F12       | `GET /library/:id` → `{deck, cards}`                                                                           | Xem trước toàn bộ từ của bộ mẫu                                                                                                                                                           |
| F12       | `POST /library/:id/add` → 201 `{deck, alreadyAdded: false}`                                                    | Sao chép bộ mẫu thành deck riêng của user (INSERT … SELECT). Đã thêm rồi → 200 `{deck, alreadyAdded: true}`, không tạo bản trùng                                                          |
| F11       | `GET /decks/:id/quiz?count&direction`                                                                          | Câu trắc nghiệm 4 đáp án `{cardId, prompt, options, answerIndex}`; < 2 thẻ → 400 `quiz_not_enough_cards`                                                                                  |
| F6        | `POST /ai/autofill`                                                                                            | `{word}` → nghĩa, IPA, loại từ, ví dụ                                                                                                                                                     |
| F6        | `POST /ai/text-to-deck`                                                                                        | `{text, level}` → danh sách từ khó + nội dung thẻ (chưa lưu)                                                                                                                              |
| F6        | `POST /ai/difficulty`                                                                                          | Chấm độ khó, cache `word_difficulty`                                                                                                                                                      |
| F5        | `GET /reviews/due?limit`, `GET /reviews/due/count`                                                             | Review today + badge số thẻ đến hạn                                                                                                                                                       |
| F9        | `GET /stats/timeline?range=30d`, `GET /stats/forgetting-curve`                                                 | Dữ liệu biểu đồ                                                                                                                                                                           |
| F9        | `GET /cards/:id/recall`                                                                                        | Xác suất nhớ hiện tại của thẻ                                                                                                                                                             |
