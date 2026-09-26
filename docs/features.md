# Memora API — Lộ trình chức năng

Các chức năng F0–F10 được dùng chung mã với repo `memora-frontend` (`docs/features.md`). File này chỉ ghi phần **API / DB / AI** của từng chức năng.
Schema và endpoint chi tiết xem ở [architecture.md](architecture.md).

## Thứ tự và phụ thuộc

```
F0 Nền tảng ─► F1 Auth ─► F2 Hồ sơ
                  │
                  ▼
               F3 Deck ─► F4 Card ─► F5 Học + SM-2 + Review today ─┬─► F7 Adaptive HLR ─► F8 Đánh giá & A/B
                             │                                    │                        │
                             └────────► F6 AI sinh nội dung ──────┘                        ▼
                                                                                   F9 Dashboard ─► F10 Hoàn thiện
```

- **SM-2 được gộp vào F5.** `POST /reviews` phải tính `due_at` ngay từ đầu, nên không tách SM-2 thành một bước sau.
- **F5 lên production ngày 18/10** để người dùng thử bắt đầu tạo `review_logs` thật, làm dữ liệu cho F7.
- **Chia `ab_group` ngay lúc đăng ký (F1),** không đợi tới F8.

---

## F0 — Nền tảng

- **Hạ tầng:**
  - Postgres dùng Neon, branch `staging` / `main`.
  - Mỗi môi trường một Hyperdrive.
  - Hai Worker `memora-api-staging` và `memora-api`.
  - Secrets: `JWT_SECRET`, `LLM_API_KEY`.
- **DB:**
  - Drizzle schema cho **toàn bộ** bảng, kể cả các bảng AI và model.
  - Migration đầu tiên.
  - `scripts/seed.ts`: 1 user demo, 2 deck, ~50 thẻ.
- **API:**
  - Scaffold Hono.
  - Middleware `db` tạo client cho mỗi request.
  - Error handler trả `{error:{code,message}}`.
  - `GET /v1/health`.
  - Log có kèm request id.
- **CI/CD:**
  - PR: lint, typecheck, test.
  - Merge vào `main`: `drizzle-kit migrate` rồi deploy staging.
  - Tag `v*`: deploy production.

**Hoàn thành khi:** `/v1/health` trên staging trả về ok và query được DB.

## F1 — Xác thực

- **Endpoint:** `register`, `login`, `logout`, `refresh`, `GET /me`.
- **Mật khẩu:** hash bằng PBKDF2-SHA256 qua `crypto.subtle`, 100k vòng lặp, so sánh constant-time.
- **Token:**
  - Access JWT sống 15 phút.
  - Refresh token sống 30 ngày, DB chỉ lưu hash, rotate sau mỗi lần refresh.
  - **Nếu một refresh token đã dùng rồi bị dùng lại, thu hồi toàn bộ token của user đó.**
  - Cả hai đặt trong cookie `httpOnly; Secure; SameSite=Lax`.
- **Rate limit:** `/auth/login` và `/auth/register` giới hạn theo IP (Rate Limiting binding).
- **Nhóm A/B:** lúc đăng ký gán `ab_group = hash(user.id) % 2`. Giá trị này không đổi về sau.
- **Test:** trùng email, sai mật khẩu, token hết hạn, refresh token bị dùng lại, route cần đăng nhập trả 401.

## F2 — Hồ sơ cá nhân

- `PATCH /me` sửa được `name`, `timezone`, `level`, `daily_new_limit`.
- `POST /me/password` bắt buộc nhập mật khẩu cũ, sau khi đổi thì thu hồi các refresh token khác.

## F3 — Deck

- **DB:**
  - Index `(user_id, updated_at)`.
  - Extension `pg_trgm` kèm index GIN trên `title`.
  - Cột `card_count`.
- **API:**
  - CRUD và list, hỗ trợ `page`, `limit`, `q`, `sort`.
  - Mọi truy vấn deck đều đi qua `getOwnedDeck(db, userId, deckId)`. Không phải chủ thì trả **404** chứ không trả 403, để không lộ việc deck tồn tại.
  - Xóa deck thì cascade sang card, progress và log.
- **Test:** user A không đọc / sửa / xóa được deck của user B; phân trang đúng; search có dấu tiếng Việt.

## F4 — Card

- **DB:** thêm `word_normalized` (trim + lowercase) và `unique(deck_id, word_normalized)`.
- **API:**
  - CRUD thẻ.
  - Bulk create dùng `ON CONFLICT DO NOTHING`, trả về danh sách từ bị trùng.
  - Import CSV: tối đa 2.000 dòng / 1 MB. Dòng nào lỗi thì báo dòng đó, không làm hỏng cả file.
  - Cập nhật `card_count` sau mỗi thay đổi.
- **Test:** trùng từ khác hoa thường, CSV sai cột, dấu phẩy nằm trong dấu ngoặc kép, file quá lớn.

## F5 — Chế độ học + SM-2 + Review today

- **`srs/sm2.ts`:** hàm thuần `next(state, grade)`. Quy đổi grade như sau:

  | Kết quả                | Grade |
  | ---------------------- | ----- |
  | Chưa nhớ               | 1     |
  | Nhớ, phản hồi < 3s     | 5     |
  | Nhớ, phản hồi < 8s     | 4     |
  | Nhớ, phản hồi chậm hơn | 3     |

- **`GET /decks/:id/study`:** trả thẻ đến hạn trước, sau đó tới thẻ mới (tối đa `daily_new_limit`).
- **`POST /reviews` chạy trong 1 transaction:**
  - Insert vào `review_logs`, ghi đủ `delta_days`, `algorithm`, `predicted_p`, `response_ms`, `model_version`. **Đây là dữ liệu train cho F7, sau này không bổ sung lại được.**
  - Upsert `study_progress`.
  - Tính `due_at`.
- **Thêm endpoint:** `GET /reviews/due` và `GET /reviews/due/count`.
- **Chống ghi trùng:** client gửi kèm `clientReviewId`, API bỏ qua request trùng id (trường hợp double click).
- **Test:** unit test SM-2 theo bảng giá trị mong đợi, test chống ghi trùng.

**Hoàn thành khi:** thẻ đã ôn biến mất khỏi danh sách đến hạn và quay lại đúng ngày. Sau đó **deploy production** để người dùng thử bắt đầu dùng.

## F6 — AI sinh nội dung

- **`ai/llm-client.ts`:**
  - Timeout 20s.
  - Retry có backoff khi gặp 429 hoặc 5xx.
  - Output dạng JSON schema, parse lại bằng zod. Sai schema thì retry 1 lần.
- **Cache:** key là `sha256(type + model + input đã chuẩn hóa)`, lưu trong `ai_cache`. Tra cache trước khi gọi LLM.
- **Quota:** ví dụ 50 lượt/ngày/user, đếm từ `ai_generation_logs`. Hết lượt thì trả 429 kèm số lượt còn lại.
- **Endpoint:**
  - `POST /ai/autofill`
  - `POST /ai/text-to-deck`: giới hạn ~5.000 ký tự, chỉ trả kết quả xem trước, chưa lưu.
  - `POST /ai/difficulty`
- **Tự chấm độ khó:** khi tạo thẻ mà từ chưa có trong `word_difficulty`, gọi chấm độ khó qua `executionCtx.waitUntil()`.
- **Test:** mock LLM cho các trường hợp JSON hỏng, timeout, lần gọi thứ hai trúng cache, vượt quota.

## F7 — Adaptive Spaced Repetition (HLR)

- **`srs/hlr.ts`:**
  - Công thức `h = 2^(θ·x)`, `p = 2^(-Δ/h)`.
  - Hẹn lịch ôn tại `p = 0.9`, tức `Δ = -h·log2(0.9)`, kẹp trong khoảng [1 giờ, 180 ngày].
- **`srs/features.ts`:**
  - Các feature: bias, √(1+số lần đúng), √(1+số lần sai), streak, log(response time), độ khó từ.
  - Với dữ liệu Duolingo, feature nào không có thì dùng giá trị mặc định.
- **Script chạy bằng Node:**
  - `import-duolingo.ts`
  - `train-hlr.ts`: gradient descent + L2, ghi kết quả vào `model_weights` với `is_active = false`.
- **Scheduler:**
  - Dùng SM-2 khi `review_count < 50` hoặc `ab_group = 'sm2'`.
  - Các trường hợp còn lại dùng HLR.
  - Weights đang active được cache trong isolate 5 phút.
- **Vận hành:**
  - Github Actions chạy hằng tuần: train rồi evaluate. **Chỉ kích hoạt model mới nếu AUC / MAE tốt hơn bản đang chạy.**
  - Khi phiên bản model thay đổi, cron trên Worker tính lại `due_at`.
- **Test:** `p` giảm dần theo thời gian; nhớ đúng liên tiếp thì khoảng ôn tăng; cold start dùng SM-2; weights lỗi thì quay về SM-2.

## F8 — Đánh giá & A/B

- **`scripts/evaluate.ts`:**
  - Chia train/test theo thời gian, tỉ lệ 80/20.
  - Tính AUC và MAE cho cả HLR và SM-2 (SM-2 được quy đổi ra `p`).
  - Xuất JSON / CSV cho báo cáo.
- **`scripts/ab-report.ts`:**
  - So sánh tỉ lệ nhớ đúng và số lượt ôn trên mỗi từ đã thuộc giữa hai nhóm.
  - Chỉ tính user có từ 50 lượt ôn trở lên.
  - Báo cáo kèm khoảng tin cậy.

## F9 — Thống kê

- **`stats/overview`:** số từ đã học, tỉ lệ ghi nhớ, streak. Streak gom theo ngày dựa trên `users.timezone`.
- **`stats/timeline`, `stats/forgetting-curve`:** tính bằng SQL aggregate, không tính trong JS.
- **`cards/:id/recall`:** dự đoán bằng HLR cho mọi user, kể cả nhóm SM-2 (chỉ để hiển thị).
- **Test:** đối chiếu kết quả với truy vấn SQL viết tay trên dữ liệu seed.

## F10 — Hoàn thiện

- **Hiệu năng:** chạy `EXPLAIN ANALYZE` cho truy vấn danh sách đến hạn và stats, bổ sung index.
- **Bảo mật:** soát phân quyền mọi route, không lộ API key, validate mọi input.
- **Deploy:** gắn custom domain `api.<domain>`; unit và integration test phải xanh mới được deploy.

---

## Lịch (phần API)

| Tuần          | Chức năng  | Backend                                         | AI/ML                                          | DevOps                           | QA                         |
| ------------- | ---------- | ----------------------------------------------- | ---------------------------------------------- | -------------------------------- | -------------------------- |
| 26/09 – 04/10 | F0, F1, F2 | Scaffold, schema, auth, hồ sơ                   | Review schema; prototype `llm-client` + prompt | Neon, Hyperdrive, Workers, CI/CD | Test auth                  |
| 05/10 – 11/10 | F3, F4     | Deck, Card, import CSV                          | `sm2.ts` + test, `features.ts`                 | Preview deploy                   | Test CRUD, test phân quyền |
| 12/10 – 18/10 | F5         | Study queue, `POST /reviews`, danh sách đến hạn | Tích hợp SM-2, `import-duolingo.ts`            | Deploy production + domain       | Test API học               |
| 19/10 – 25/10 | F6         | Cache, quota, log AI                            | 3 endpoint AI + prompt, chấm độ khó            | Secrets LLM, theo dõi chi phí    | Test với LLM mock          |
| 26/10 – 01/11 | F7         | Scheduler, load weights, cron                   | `hlr.ts`, `train-hlr.ts`                       | GH Actions retrain               | Unit test HLR              |
| 02/11 – 08/11 | F8, F9     | API stats                                       | `evaluate.ts`, `ab-report.ts`                  | —                                | Đối chiếu số liệu          |
| 09/11 – 15/11 | F10        | Tối ưu query                                    | Chạy đánh giá cuối, xuất số liệu               | Deploy cuối                      | Test tổng thể, bảo mật     |

## Rủi ro

| Rủi ro                        | Cách xử lý                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Dữ liệu thật ít (~2–3 tuần)   | Huấn luyện chính bằng dataset Duolingo, dữ liệu thật dùng để đánh giá / tinh chỉnh; ghi rõ giới hạn này trong báo cáo. |
| A/B không đủ ý nghĩa thống kê | Kết quả chính là đánh giá offline (AUC / MAE); A/B là kết quả bổ trợ, kèm khoảng tin cậy.                              |
| Chi phí / độ trễ LLM          | Cache, quota, dùng model rẻ cho autofill và chấm độ khó.                                                               |
| Worker vượt giới hạn CPU      | Không huấn luyện trong Worker; stats tính bằng SQL aggregate.                                                          |
