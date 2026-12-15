# memora-api

Backend cho Memora — ứng dụng flashcard học từ vựng, có AI sinh nội dung, lịch ôn SM-2 (độ khó của từ do AI chấm) và gói Premium thanh toán qua VNPay.

Stack: Hono · Cloudflare Workers · PostgreSQL qua Hyperdrive (driver `pg`) · Drizzle ORM · zod · Vitest (`@cloudflare/vitest-pool-workers`).

## Tài liệu

- [docs/architecture.md](docs/architecture.md) — quyết định kỹ thuật, cấu trúc thư mục, schema DB, danh sách endpoint.
- [docs/features.md](docs/features.md) — chức năng F0–F18, việc cần làm, tiêu chí hoàn thành, lịch theo tuần.
- [docs/deploy.md](docs/deploy.md) — CI/CD, thiết lập Hyperdrive / secrets, phát hành production.
- [docs/sm2.md](docs/sm2.md) — thuật toán SM-2 đang dùng: chấm điểm, công thức, EF ban đầu theo độ khó, mốc đến hạn, hàng đợi học, khác biệt với SM-2 gốc.
- [docs/hlr.md](docs/hlr.md) — thiết kế Half-Life Regression (F7) và đánh giá A/B (F8). **Không làm** (đã chốt SM-2), giữ làm hướng phát triển.

Trước khi làm một chức năng, đọc mục tương ứng trong `docs/features.md`. Nếu có thay đổi schema hoặc endpoint thì cập nhật `docs/architecture.md` trong cùng thay đổi đó. Làm xong một chức năng (code, test, cập nhật tài liệu) thì thêm ✅ vào tiêu đề mục đó trong `docs/features.md` của **cả hai** repo.

## Lệnh

Workspace gốc gọi các script bên dưới theo đúng tên, nên không được đổi tên chúng.

| Lệnh                                              | Việc                                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm run dev`                                     | `wrangler dev` ở cổng **8787**                                                                     |
| `npm run lint` / `npm run typecheck` / `npm test` | ESLint / `tsc --noEmit` / Vitest                                                                   |
| `npm run db:generate`                             | `drizzle-kit generate` (sau khi sửa `src/db/schema.ts`)                                            |
| `npm run db:migrate`                              | `drizzle-kit migrate` vào DB trong `DATABASE_URL`                                                  |
| `npm run db:seed`                                 | `tsx scripts/seed.ts` — thư viện bộ từ mẫu + tài khoản demo                                        |
| `npm run db:seed:users`                           | User mẫu (id `5eed0000-…`, gmail; 40, `-- --count 50`): gói, giao dịch, học, log AI, nhật ký admin |
| `npm run db:seed:library`                         | Thêm bộ từ mẫu còn thiếu từ `data/library` (không ghi đè); `-- --reset` ghi đè; CI chạy khi deploy |
| `npm run db:check-library`                        | Kiểm tra dữ liệu `data/library` (không cần DB), in số bộ / số từ mỗi trình độ                      |
| `npm run db:score-difficulty`                     | AI chấm bù độ khó cho các từ chưa có trong `word_difficulty` (F17)                                 |
| `npm run db:studio`                               | Drizzle Studio xem dữ liệu                                                                         |
| `npm run cf-typegen`                              | `wrangler types` — chạy lại sau khi sửa `wrangler.jsonc` hoặc `.dev.vars`                          |
| `npm run deploy`                                  | `wrangler deploy` (bình thường deploy qua CI)                                                      |

Chạy local:

- **Postgres local:** `localhost:5432` (Laragon, PostgreSQL 18, user `postgres`, trust auth).
  - Database `memora` dùng cho dev, `memora_test` dùng cho test.
  - Hyperdrive bắt buộc URL có mật khẩu, nên URL dùng dạng `postgres:postgres@…`.
- **`.env`** (chép từ `.env.example`) chứa các biến sau:
  - `DATABASE_URL`: cho drizzle-kit và scripts.
  - `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`: `wrangler dev` tự đọc biến này.
  - `TEST_DATABASE_URL`: cho test.
- **`.dev.vars`** (chép từ `.dev.vars.example`) chứa:
  - Secrets: `JWT_SECRET`, `LLM_API_KEY`, `RESEND_API_KEY`, `GOOGLE_CLIENT_SECRET`, `VNPAY_HASH_SECRET`.
  - Trên production (Worker `api`, không có staging), các giá trị này (cùng `APP_URL`, `EMAIL_FROM`, `GOOGLE_CLIENT_ID`, `VNPAY_TMN_CODE`) đặt trên Cloudflare Dashboard, không nằm trong `wrangler.jsonc` hay GitHub; `keep_vars: true` giữ chúng khi deploy. Thêm biến runtime mới thì cập nhật `.dev.vars.example`, bảng ở `docs/deploy.md` (bước 7) và `REQUIRED_CONFIG` trong `src/routes/health.ts` nếu bắt buộc.
  - Biến ghi đè `wrangler.jsonc` khi dev: `APP_URL=http://localhost:4321`, `EMAIL_FROM`, `GOOGLE_CLIENT_ID`.
- **Email khi dev:** mọi email (xác thực, đặt lại mật khẩu) đều được **in ra console** của `npm run dev`, lấy link ở đó. Nếu chưa verify domain trên Resend thì chỉ gửi thật được tới email chủ tài khoản Resend.
- **Đăng nhập Google khi dev:** cần `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` và redirect URI `http://localhost:4321/api/v1/auth/google/callback` trong Google Cloud Console (xem `docs/deploy.md`). Còn trống thì nút Google chỉ báo "chưa được bật".
- **Tài khoản demo** sau khi chạy `db:seed`: `demo@memora.local` / `demo1234` (đã xác thực email, đã làm khảo sát, Premium 1 năm, có sẵn 30 ngày lịch sử ôn mô phỏng bằng SM-2 thật — `scripts/lib/simulate-history.ts`).
- **Tài khoản admin** sau khi chạy `db:seed`: `ct03dev@gmail.com` và `ctchannel89@gmail.com`, mật khẩu `admin1234` (khớp `ADMIN_EMAILS` trong `wrangler.jsonc`), trang quản trị ở `http://localhost:4321/admin`. Seed còn tạo vài giao dịch mẫu `MEMSEED*` cho tài khoản demo.
- **VNPay khi dev:** cần `VNPAY_TMN_CODE` / `VNPAY_HASH_SECRET` sandbox (đăng ký ở sandbox.vnpayment.vn, xem `docs/deploy.md`). Còn trống thì nút thanh toán báo "chưa được bật". VNPay không gọi được IPN về localhost: đơn được xác nhận khi trình duyệt quay về `/billing/return`.
- **Test:**
  - Chạy trong workerd, dùng DB `memora_test`.
  - `test/global-setup.ts` tự apply migration trước khi chạy.
  - Gọi Worker qua `TestClient` trong `test/helpers.ts`: tự lưu cookie, mỗi client có IP riêng để không đụng rate limit.
  - `registerClient()` tạo user mới đã xác thực email và đang đăng nhập; `registerUnverified()` dừng trước bước xác thực; `testDb()` truy cập DB trực tiếp khi cần chuẩn bị dữ liệu.
  - Dịch vụ ngoài được giả lập trong `test/fakes.ts` bằng cách chặn `fetch` (worker chạy chung isolate với test): email gửi tới Resend vào mảng `sentEmails` (lấy token bằng `lastEmailToken()`); token endpoint của Google trả theo `mockGoogleToken()`.
  - Email trong test luôn sinh ngẫu nhiên (`uniqueEmail()`), không cần dọn DB giữa các test.
  - Helper cho F3–F5: `createDeck()`, `addCards()`, `review()`. Muốn thẻ đến hạn ngay thì sửa `study_progress.due_at` qua `testDb()`.
  - Admin trong test: `registerClient()` rồi đặt `users.role = 'admin'` qua `testDb()` (xem `registerAdmin()` trong `test/admin.test.ts`). `ADMIN_EMAILS` của test là `boss@memora.test, Second-Boss@memora.test`.
  - Cấu hình runtime (`app_settings`) dùng chung cho mọi file test chạy song song: test chỉ được đổi khóa không test nào khác dựa vào (hiện là `announcement`) và phải khôi phục. Hiệu lực của giá / dùng thử / quota kiểm tra bằng E2E của frontend.
  - User mới còn 10 phút dùng thử nên dùng được mọi tính năng Premium. Muốn thử gói miễn phí thì đặt `users.trial_used_seconds = 600` qua `testDb()`. Dữ liệu VNPay gửi về được ký bằng `hmacSha512(secret, signData(params))` với secret test trong `vitest.config.ts` (xem `test/billing.test.ts`).
  - `testTimeout` là 20s: test đầu tiên của mỗi file chậm vì khởi động worker cộng với băm PBKDF2, trong lúc nhiều file chạy song song.
  - Hàm thuần (`src/srs/*`, `src/lib/csv.ts`, `computeStreak`) có unit test trong `test/units.test.ts`.
  - `vitest.config.ts` alias `pg-protocol` và `pg-cloudflare` sang bản CJS/workerd, vì module runner của vitest không tự resolve đúng như wrangler.
- **Sửa schema:** sửa `src/db/schema.ts` → `npm run db:generate` → xem lại file SQL trong `drizzle/` → `npm run db:migrate`. Extension Postgres (vd `pg_trgm`) phải viết trong custom migration (`drizzle-kit generate --custom`).

## Quy tắc code

- **Phân tầng:** `routes/` chỉ parse / validate input rồi gọi `services/`. Business logic nằm trong `services/`, truy cập DB qua Drizzle.
- **`src/srs/` là TypeScript thuần:** không import Hono, Drizzle hay API của Workers. Script Node (`scripts/train-hlr.ts`, `evaluate.ts`) dùng lại chính code này.
- **Runtime Workers:** không dùng module chỉ có trên Node.
  - Crypto dùng `crypto.subtle`.
  - Hash mật khẩu dùng PBKDF2, tối đa 100.000 vòng lặp.
- **DB client:** tạo mới cho mỗi request (middleware `db`), không giữ client ở module scope.
- **Migration:** chỉ chạy từ local / CI, **không bao giờ** chạy trong Worker.
- **Input:** mọi input đều validate bằng helper `validate()` trong `src/lib/validate.ts` (bọc `zValidator`, trả lỗi đúng format kèm `fields`). Schema dùng chung (email, password, timezone…) nằm ở `src/lib/schemas.ts`.
- **Lỗi:**
  - Luôn trả dạng `{ error: { code, message } }`; ném `AppError(status, code, message)` từ service.
  - `message` bằng tiếng Anh; frontend hiển thị theo `code`, nên thêm `code` mới thì báo cho frontend (`src/lib/errors.ts`).
  - Không trả **401** cho lỗi nghiệp vụ (vd sai mật khẩu hiện tại), vì frontend coi 401 là hết phiên và sẽ gọi refresh.
- **Auth:**
  - Route cần đăng nhập dùng middleware `requireAuth`, lấy user qua `c.var.userId` (và `c.var.userRole`). `requireAuth` đọc dòng `users` mỗi request để chặn ngay tài khoản bị khóa (F18); đừng bỏ bước này để "tối ưu".
  - Mọi đường tạo phiên đi qua `issueSession()`, hàm này từ chối tài khoản bị khóa (403 `account_locked`). Thêm đường đăng nhập mới thì cũng dùng hàm này.
  - Cookie phiên đọc / ghi qua `src/lib/cookies.ts`.
  - User trả ra client luôn chọn cột qua `publicUserColumns`, không bao giờ trả `passwordHash` hay `abGroup`.
  - Endpoint nhận email từ người dùng (gửi lại xác thực, quên mật khẩu) luôn trả 204, không để lộ email nào đã đăng ký.
  - Token gửi qua email tạo / tiêu bằng `issueEmailToken()` / `consumeEmailToken()`: dùng một lần, DB chỉ lưu sha256.
  - Link trong email và redirect sau OAuth dùng `env.APP_URL` (URL của frontend); `next` luôn qua `safeNextPath()`.
- **Phân quyền:**
  - Mọi truy vấn deck / card phải lọc theo user hiện tại, dùng helper `getOwnedDeck()` (card thì join qua deck).
  - Không phải chủ hoặc id không phải UUID (`isUuid()`) thì trả **404**.
- **Deck / card:**
  - Sau khi thêm / xóa thẻ, gọi `refreshDeckCardCount()` để giữ đúng `card_count` (tiến độ "chưa học" tính từ cột này).
  - Chống trùng từ qua `normalizeWord()` và unique index `(deck_id, word_normalized)`.
  - Thẻ tạo cùng một lần có `created_at` cách nhau 1ms để giữ đúng thứ tự người dùng nhập.
- **Thư viện bộ từ mẫu (F12):**
  - Từ F18, **DB là nguồn chính**: admin sửa thư viện ở trang quản trị (`/admin/library`). `data/library/*.ts` chỉ là dữ liệu khởi tạo: `seedLibrary()` chỉ thêm bộ có `slug` chưa tồn tại, không ghi đè / xóa. Sửa `data/library` thì chạy `npm run db:check-library` (kiểm tra bằng `validateLibrary()`); muốn áp đè lên DB thì `npm run db:seed:library -- --reset` (mất chỉnh sửa của admin trên các bộ đó).
  - `slug` là khóa ổn định để seed nhận ra bộ đã có.
  - Truy vấn thư viện phía người học luôn lọc `is_published = true` (bộ admin ẩn); thêm truy vấn mới cũng vậy.
  - "Thêm" là **sao chép** thành deck riêng (`decks.source_library_deck_id`). Không để user học trực tiếp trên `library_cards`.
  - Mỗi bộ phải có `ageGroups` (F15) ngoài `interests`.
- **Khảo sát ban đầu (F13):**
  - Kết quả lưu ở `learner_profiles`; `needsOnboarding` (trong `publicUserColumns`) = chưa có dòng nào.
  - Mã mục tiêu / chủ đề / số phút / nhóm tuổi (`AGE_GROUPS`, F15) nằm ở `src/lib/schemas.ts`: chỉ thêm, không đổi tên. Thêm mã thì cập nhật nhãn ở frontend (`src/lib/onboarding.ts`), và gắn chủ đề mới cho bộ thư viện phù hợp (`interests` trong `data/library`).
- **Tiến độ:**
  - Trạng thái của thẻ lấy từ `study_progress`: chưa có dòng → `new`; `streak = 0` → `learning` (chưa nhớ); `streak ≥ 1` → `mastered` (đã nhớ). Dùng `cardStatus()`.
  - Mọi số liệu tổng hợp tính bằng SQL aggregate, không tính trong JS.
- **`POST /reviews`:**
  - Ghi `review_logs` và `study_progress` trong **một transaction**, khóa dòng `study_progress` bằng `FOR UPDATE`.
  - Ghi đủ các cột feature (`delta_days`, `response_ms`, `algorithm`, `predicted_p`, `model_version`, `source`). Thiếu thì không bổ sung lại được.
  - `delta_days = null` nghĩa là lần ôn đầu tiên của thẻ; giới hạn "thẻ mới mỗi ngày" đếm dựa vào điều này.
  - `due_at` tính bằng `dueDate(state, now, user.timezone)`: ôn theo ngày thì đến hạn từ 0 giờ sáng địa phương, chưa nhớ thì 10 phút sau. Truy vấn "đến hạn" luôn là `due_at <= now()`; không tự so sánh theo ngày ở chỗ khác.
- **LLM (F6, Gemini):**
  - Gọi qua `generateJson()` trong `src/ai/llm-client.ts`, luôn đi qua `runAiTask()` (`src/services/ai.ts`) để có cache, quota và log.
  - Model đặt ở `LLM_MODEL` (`wrangler.jsonc`), key là secret `LLM_API_KEY`. Đầu ra luôn có `responseSchema` + schema zod.
  - Luôn tra `ai_cache` và kiểm tra quota trước khi gọi.
  - Luôn ghi `ai_generation_logs`.
  - Test giả lập Gemini bằng `mockGemini()` / `geminiJson()` trong `test/fakes.ts`; vitest dùng key giả `test-llm-key`. Fake mặc định trả lời các lượt chấm độ khó (score 5, B1) để test khác không phải lo.
  - Ngoại lệ: chấm độ khó (F17, `src/services/difficulty.ts`) gọi `generateJson()` trực tiếp, chạy nền bằng `waitUntil`, không tính quota của user (dữ liệu dùng chung, mỗi từ chấm một lần), nhưng vẫn ghi `ai_generation_logs`. Việc chạy nền phải tự tạo DB client riêng, vì client của request đã đóng.
- **Độ khó của từ (F17):** `word_difficulty` dùng chung mọi user, khóa theo `word_normalized` + `language`; join bằng `difficultyJoin`. Thêm đường tạo thẻ mới thì gọi `scoreDeckInBackground()`. Lần ôn đầu của thẻ dùng `initialState(difficulty)` (EF ban đầu theo độ khó, `docs/sm2.md` mục 4).
- **Quản trị (F18):**
  - Route trong `src/routes/admin.ts` dùng `requireAuth` + `requireAdmin` (403). Nội dung (`admin-content.ts`) và hệ thống (`admin-system.ts`) được gắn **bên trong** `adminRoutes` bằng `.route('/', …)` để dùng chung middleware; gắn riêng ở `/admin` thì `requireAuth` chạy hai lần. Logic nằm ở `src/services/admin/*`.
  - `requirePremium` cho admin đi qua (không tính giờ dùng thử).
  - Mọi thao tác ghi dữ liệu của admin gọi `audit()` (`services/admin/audit.ts`) trong cùng transaction. `data` không bao giờ chứa mật khẩu hay token.
  - Không cho admin thao tác lên chính mình hay email trong `ADMIN_EMAILS` khi khóa / gỡ quyền / xóa (`guardTarget()`).
  - Thống kê toàn hệ thống dùng múi giờ của admin đang xem; luôn tính bằng SQL aggregate.
  - Subquery tương quan trong `sql\`\``phải ghi rõ`"bảng"."cột"`của truy vấn ngoài: khi select một bảng, Drizzle render`${bang.cot}` không kèm tên bảng.
- **Cấu hình runtime (F18):**
  - Giá Premium, số ngày, thời gian dùng thử, giới hạn bộ từ miễn phí, quota / bật tắt AI, banner là cấu hình trong `app_settings`, đọc qua `getSettings(db)` (JS) hoặc `trialSecondsSql` (SQL). Không viết hằng số mới cho các giá trị này.
  - Thêm khóa: thêm vào `settingsSchema` + `DEFAULT_SETTINGS` (`src/services/settings.ts`), vào `getPublicSettings()` nếu frontend cần, vào form `AdminSettingsForm` của frontend, và bảng khóa trong `docs/features.md` (F18 đợt 3).
  - Giá / số ngày được chốt vào đơn lúc tạo (`payments.amount`, `payments.days`); đổi cấu hình không ảnh hưởng đơn cũ.
- **Premium (F16):**
  - Tính năng Premium dùng middleware `requirePremium` (sau `requireAuth`); không đủ quyền trả **402** `premium_required`. Danh sách tính năng nào là Premium ở `docs/features.md` mục F16; thêm / bỏ thì cập nhật cả frontend (`PremiumGate`, `lib/plan.ts`).
  - Quyền và dùng thử nằm ở `src/services/premium.ts` (`getAccess`, `recordTrialUsage`); không tự so sánh `premium_until` ở chỗ khác.
  - VNPay: ký / kiểm tra chữ ký chỉ qua `src/lib/vnpay.ts`. Xác nhận đơn chỉ qua `confirmVnpayPayment()` (cập nhật có điều kiện `status = 'pending'`, cộng Premium trong cùng transaction). IPN luôn trả 200 `{RspCode, Message}`, không dùng format lỗi chung.
- **Việc nặng:** không huấn luyện model hay tính toán nặng trong Worker. Việc đó chạy bằng script Node trong Github Actions.

## Git

- Commit theo Conventional Commits (`feat(auth): …`, `fix(cards): …`).
- Branch đặt tên `feat/F<số>-<mô-tả>`, ví dụ `feat/F3-deck-crud`.
- Không commit `.dev.vars`, `.env*`, `.wrangler/`. Commit `worker-configuration.d.ts` và thư mục `drizzle/`.
- CI/CD:
  - PR chạy check.
  - Push vào `main` deploy thẳng production (không có staging). Secrets của CI (`CLOUDFLARE_*`, `DATABASE_URL`) để ở mức repository. Chi tiết xem [docs/deploy.md](docs/deploy.md).
