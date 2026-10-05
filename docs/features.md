# Memora API — Lộ trình chức năng

Các chức năng F0–F13 được dùng chung mã với repo `memora-frontend` (`docs/features.md`). File này chỉ ghi phần **API / DB / AI** của từng chức năng.
Schema và endpoint chi tiết xem ở [architecture.md](architecture.md).

**Trạng thái:** tiêu đề có ✅ là chức năng đã làm xong (code, test, tài liệu). Chưa có ✅ là chưa làm hoặc đang làm dở.

## Thứ tự và phụ thuộc

```
F0 Nền tảng ─► F1 Auth ─► F2 Hồ sơ
                  │
                  ▼
               F3 Deck ─► F4 Card ─► F5 Học + SM-2 + Review today + Tiến độ cơ bản ─┬─► F7 Adaptive HLR ─► F8 Đánh giá & A/B
                             │                                                      │                        │
                             └────────► F6 AI sinh nội dung ────────────────────────┤                        ▼
                                                                                    └─► F11 Trắc nghiệm   F9 Dashboard nâng cao ─► F10 Hoàn thiện
```

- **SM-2 được gộp vào F5.** `POST /reviews` phải tính `due_at` ngay từ đầu, nên không tách SM-2 thành một bước sau.
- **Tiến độ cơ bản được gộp vào F5.** "Theo dõi tiến độ" là yêu cầu bắt buộc của đề tài, nên không để nằm sau phần mở rộng (F7). F9 chỉ còn phần biểu đồ nâng cao.
- **F5 lên production ngày 18/10** để người dùng thử bắt đầu tạo `review_logs` thật, làm dữ liệu cho F7.
- **Chia `ab_group` ngay lúc đăng ký (F1),** không đợi tới F8.

**Thứ tự ưu tiên khi trễ lịch:**

| Nhóm                 | Chức năng                                             | Ghi chú                            |
| -------------------- | ----------------------------------------------------- | ---------------------------------- |
| Bắt buộc theo đề tài | F1–F5                                                 | Gồm tiến độ cơ bản; không được cắt |
| Mở rộng đề tài gợi ý | F11 (trắc nghiệm), F9 (biểu đồ), F7–F8 (SRS nâng cao) |                                    |
| Ngoài đề             | F6 (AI sinh nội dung)                                 | Cắt đầu tiên nếu thiếu thời gian   |

---

## F0 — Nền tảng ✅

- **Hạ tầng:**
  - Chỉ một môi trường production, không có staging: Worker `api` (https://api.memora-2ba.workers.dev), một Hyperdrive.
  - Biến runtime và secrets đặt trên Cloudflare Dashboard (xem `docs/deploy.md`).
- **DB:**
  - Drizzle schema cho **toàn bộ** bảng, kể cả các bảng AI và model.
  - Migration đầu tiên.
  - `scripts/seed.ts`: thư viện bộ từ mẫu, 1 user demo (đã làm khảo sát), 2 deck, 20 thẻ.
- **API:**
  - Scaffold Hono.
  - Middleware `db` tạo client cho mỗi request.
  - Error handler trả `{error:{code,message}}`.
  - `GET /v1/health`.
  - Log có kèm request id.
- **CI/CD:**
  - PR: lint, typecheck, test.
  - Push vào `main`: `drizzle-kit migrate` rồi deploy production.

**Hoàn thành khi:** `/v1/health` trên production trả về ok và query được DB.

## F1 — Xác thực ✅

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

## F2 — Hồ sơ cá nhân ✅

- `PATCH /me` sửa được `name`, `timezone`, `level`, `daily_new_limit`.
- `POST /me/password` bắt buộc nhập mật khẩu cũ, sau khi đổi thì thu hồi các refresh token khác.

## F3 — Deck ✅

- **DB:**
  - Index `(user_id, updated_at)`.
  - Extension `pg_trgm` kèm index GIN trên `title`.
  - Cột `card_count`.
- **API:**
  - CRUD và list, hỗ trợ `page`, `limit`, `q`, `sort`.
  - Mọi truy vấn deck đều đi qua `getOwnedDeck(db, userId, deckId)`. Không phải chủ thì trả **404** chứ không trả 403, để không lộ việc deck tồn tại.
  - Xóa deck thì cascade sang card, progress và log.
- **Test:** user A không đọc / sửa / xóa được deck của user B; phân trang đúng; search có dấu tiếng Việt.

## F4 — Card ✅

- **DB:** thêm `word_normalized` (trim + lowercase) và `unique(deck_id, word_normalized)`.
- **API:**
  - CRUD thẻ.
  - Bulk create dùng `ON CONFLICT DO NOTHING`, trả về danh sách từ bị trùng.
  - Import CSV: tối đa 2.000 dòng / 1 MB. Dòng nào lỗi thì báo dòng đó, không làm hỏng cả file.
  - Cập nhật `card_count` sau mỗi thay đổi.
- **Test:** trùng từ khác hoa thường, CSV sai cột, dấu phẩy nằm trong dấu ngoặc kép, file quá lớn.

## F5 — Chế độ học + SM-2 + Review today ✅

Mô tả chi tiết thuật toán SM-2 đang chạy (công thức, ví dụ, khác biệt với SM-2 gốc): [sm2.md](sm2.md).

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
  - Tính `due_at`: chưa nhớ → 10 phút sau; ôn theo ngày → 0 giờ sáng (múi giờ của user) của ngày đến hạn, không theo đúng giờ phút đã học. Migration `0007` làm tròn các `due_at` cũ theo cách này.
- **Thêm endpoint:** `GET /reviews/due` và `GET /reviews/due/count`.
- **Chống ghi trùng:** client gửi kèm `clientReviewId`, API bỏ qua request trùng id (trường hợp double click).
- **Tiến độ cơ bản (bắt buộc theo đề tài):**
  - Trạng thái mỗi thẻ của user, tính từ `study_progress`:

    | Trạng thái | Điều kiện                                     |
    | ---------- | --------------------------------------------- |
    | Chưa học   | Chưa có dòng trong `study_progress`           |
    | Chưa nhớ   | Lần ôn gần nhất bấm "Chưa nhớ" (`streak = 0`) |
    | Đã nhớ     | Lần ôn gần nhất bấm "Đã nhớ" (`streak ≥ 1`)   |

  - `GET /decks` và `GET /decks/:id` trả thêm `progress: { new, learning, mastered, due }`, tính bằng một SQL aggregate.
  - `GET /stats/overview`: tổng số từ đã học / đã nhớ, tỉ lệ nhớ đúng, streak số ngày học liên tiếp (gom theo `users.timezone`).
- **Test:**
  - Unit test SM-2 theo bảng giá trị mong đợi.
  - Test chống ghi trùng.
  - Số liệu `progress` đúng sau một chuỗi lượt ôn.

**Hoàn thành khi:**

- Thẻ đã ôn biến mất khỏi danh sách đến hạn và quay lại đúng ngày.
- Số chưa học / chưa nhớ / đã nhớ của deck cập nhật sau mỗi lượt ôn.

Sau đó **deploy production** để người dùng thử bắt đầu dùng.

## F6 — AI sinh nội dung ✅

- **Model:** Gemini, tên model trong biến `LLM_MODEL` của `wrangler.jsonc` (hiện `gemini-3.5-flash-lite`); API key là secret `LLM_API_KEY`. Chưa có key thì mọi endpoint AI trả **503** `ai_unavailable`.
- **`src/ai/llm-client.ts`:** gọi REST `generateContent`, không cần SDK.
  - Timeout 20s cho autofill, 45s cho text-to-deck (bình thường ~5–6 giây với văn bản 5.000 ký tự / 30 thẻ, nhưng Gemini đôi khi chậm đột ngột). Hết thời gian không retry.
  - Retry có backoff (0,5s rồi 1,5s) khi gặp 429, 5xx hoặc lỗi mạng.
  - Ép đầu ra JSON theo `responseSchema`, parse lại bằng zod. Sai schema thì gọi lại 1 lần, vẫn sai thì **502** `ai_failed`.
- **Cache:** key là `sha256(task + model + input đã chuẩn hóa)`, lưu trong `ai_cache`, dùng chung cho mọi người học. Tra cache trước khi gọi LLM; trúng cache không tính lượt.
- **Quota:** 50 lượt gọi Gemini thành công / ngày / người học (theo múi giờ của họ), đếm từ `ai_generation_logs` (`status = 'success'`). Hết lượt trả **429** `ai_quota_exceeded`. Mọi phản hồi AI kèm `quota`.
- **Log:** mọi lượt (`success` / `cached` / `error`) ghi vào `ai_generation_logs` kèm token, độ trễ, lỗi.
- **Endpoint:**
  - `GET /ai/quota`
  - `POST /ai/autofill` `{word, language}`: nghĩa tiếng Việt, IPA (Anh-Mỹ, hoặc Anh-Anh khi `language = en-GB`), loại từ (trong `PARTS_OF_SPEECH`), câu ví dụ.
  - `POST /ai/text-to-deck` `{text, level}`: văn bản 20–5.000 ký tự, tối đa 30 từ ở mức `level` trở lên, kèm tên bộ từ gợi ý. Chỉ trả kết quả xem trước, chưa lưu; bỏ từ trùng.
- **Bỏ AI chấm độ khó** (`POST /ai/difficulty`, tự chấm khi tạo thẻ) so với kế hoạch ban đầu: HLR không cần (xem [hlr.md](hlr.md) mục 4), lại tốn lượt LLM cho mỗi từ mới. Bảng `word_difficulty` và giá trị `difficulty` của enum `ai_task` vẫn còn trong schema nhưng không dùng.
- **Test:** `test/ai.test.ts`, Gemini giả lập bằng `mockGemini()` / `geminiJson()` trong `test/fakes.ts`: thành công + tính lượt, trúng cache (kể cả khác hoa thường, người học khác), JSON hỏng, sai schema, 429 rồi thành công, hết quota, validate input.

## F7 — Adaptive Spaced Repetition (HLR)

Thiết kế chi tiết (feature, hàm mất mát, lọc dữ liệu, quy tắc kích hoạt model): [hlr.md](hlr.md).

- **`srs/hlr.ts`:**
  - Công thức `h = 2^(θ·x)`, `p = 2^(-Δ/h)`.
  - Hẹn lịch ôn tại `p = 0.9`, tức `Δ = -h·log2(0.9)`, kẹp trong khoảng [1 giờ, 180 ngày].
- **`srs/features.ts`:**
  - Các feature: bias, √(1+số lần đúng), √(1+số lần sai), streak, log(response time lần trước). Không dùng độ khó do AI chấm (xem [hlr.md](hlr.md)).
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
  - Khi phiên bản model thay đổi **không** tính lại `due_at` đã lên lịch; model mới áp dụng từ lượt ôn kế tiếp (xem [hlr.md](hlr.md) mục 6.5).
- **Test:** `p` giảm dần theo thời gian; nhớ đúng liên tiếp thì khoảng ôn tăng; cold start dùng SM-2; weights lỗi thì quay về SM-2.

## F8 — Đánh giá & A/B

Chỉ số, cách quy đổi SM-2 ra xác suất và cách báo cáo A/B: [hlr.md](hlr.md) mục 7–8.

- **`scripts/evaluate.ts`:**
  - Chia train/test theo thời gian, tỉ lệ 80/20.
  - Tính AUC và MAE cho cả HLR và SM-2 (SM-2 được quy đổi ra `p`).
  - Xuất JSON / CSV cho báo cáo.
- **`scripts/ab-report.ts`:**
  - So sánh tỉ lệ nhớ đúng và số lượt ôn trên mỗi từ đã thuộc giữa hai nhóm.
  - Chỉ tính user có từ 50 lượt ôn trở lên.
  - Báo cáo kèm khoảng tin cậy.

## F9 — Thống kê nâng cao ✅

Số liệu cơ bản (`stats/overview`, tiến độ từng deck) đã làm ở F5. F9 thêm dữ liệu cho biểu đồ, tất cả tính bằng SQL aggregate:

- **`GET /stats/timeline?days`** (1–365, mặc định 30): mỗi ngày (theo múi giờ user, kể cả ngày không học) có số lượt ôn, số lượt nhớ, số từ mới. Lọc `reviewed_at` theo khoảng trước để dùng index `(user_id, reviewed_at)`.
- **`GET /stats/forgetting-curve?days`**: tỉ lệ nhớ đúng theo khoảng cách từ lần ôn trước, chia 7 nhóm (trong ngày, 1 ngày, 2–3 ngày, 4–7 ngày, 1–2 tuần, 2–4 tuần, trên 1 tháng). Chỉ tính flashcard, bỏ lần ôn đầu và trắc nghiệm. Nhóm chưa có dữ liệu trả `recallRate: null`.
- **Khả năng nhớ `recallProbability`** (0–1) trả kèm mỗi thẻ ở `GET /decks/:id/cards`, `GET /decks/:id/study`, `GET /reviews/due` (thay cho endpoint riêng `cards/:id/recall` trong kế hoạch ban đầu, đỡ một request mỗi thẻ). Có `half_life` (HLR) thì `2^(−Δ/h)`, chưa có thì quy đổi từ SM-2 `0,9^(Δ/I)` (xem [hlr.md](hlr.md) mục 7). Tính bằng SQL `recallProbabilitySql` trong `services/cards.ts`.
- **Dữ liệu demo:** `db:seed` mô phỏng 30 ngày học cho tài khoản demo bằng chính SM-2 của app (`scripts/lib/simulate-history.ts`, seed cố định), để dashboard và biểu đồ có số liệu ngay.
- **Test:** `test/stats.test.ts`: lượt ôn theo ngày (kể cả ngày trống, chuyển lượt ôn về 2 ngày trước), các nhóm đường cong quên (bỏ lần đầu và quiz), khả năng nhớ với SM-2 (0,9² sau 2 ngày) và với half-life (0,5 sau đúng h ngày).

## F11 — Chế độ thi trắc nghiệm ✅

- **`GET /decks/:id/quiz?count=10&direction=word_to_meaning|meaning_to_word`**
  - Chọn ngẫu nhiên `count` thẻ trong deck, ưu tiên thẻ "chưa nhớ" và đến hạn.
  - Mỗi câu gồm `{ cardId, prompt, options[4], answerIndex }`.
  - 3 đáp án sai lấy từ các thẻ khác trong cùng deck; deck ít hơn 4 thẻ thì lấy thêm từ các deck khác của user. Cần tối thiểu 2 thẻ, nếu không thì trả 400 `quiz_not_enough_cards`.
  - Trả luôn đáp án đúng: đây là tự luyện, không phải thi có chấm điểm, nên không cần giấu đáp án phía server.
- **Ghi kết quả:**
  - Mỗi câu trả lời gửi qua `POST /reviews` giống flashcard (đúng = nhớ), nên tiến độ và lịch ôn đều cập nhật.
  - `review_logs.source` (`flashcard` \| `quiz`, đã có từ F5) phân biệt nguồn. Trắc nghiệm có xác suất đoán trúng 25%, nên F7/F8 phải tách hoặc thêm feature cho `source` khi huấn luyện và đánh giá.
- **Test:** đủ 4 đáp án không trùng nhau, `answerIndex` đúng, deck ít thẻ, deck của user khác trả 404, `source` được ghi vào log.

## F12 — Thư viện bộ từ mẫu ✅

Giúp người học bắt đầu ngay mà không phải tự nhập từ.

- **Dữ liệu:**
  - `data/library/*.ts`: 39 bộ, 965 từ (A1–B2 mỗi trình độ 7 bộ, C1 6 bộ, C2 5 bộ), chia theo trình độ CEFR A1 → C2. Xem số liệu hiện tại bằng `npm run db:check-library`. Mỗi từ có nghĩa tiếng Việt, IPA (giọng Mỹ), loại từ và câu ví dụ, do nhóm tự biên soạn (không lấy từ danh sách có bản quyền).
  - Viết bằng TypeScript nên được kiểm tra kiểu. `validateLibrary()` còn kiểm tra thêm: slug hợp lệ và không trùng, không trùng từ trong một bộ, độ dài theo `cardInputSchema`, IPA dạng `/…/`.
- **Seed:**
  - `npm run db:seed:library` upsert theo `slug`, chạy lại an toàn. Bộ bị bỏ khỏi dữ liệu thì xóa khỏi thư viện, còn deck đã sao chép của người dùng vẫn giữ.
  - Được gọi trong `db:seed` (dev), `test/global-setup.ts` (test) và bước deploy của CI.
- **Sao chép thay vì dùng chung:**
  - `POST /library/:id/add` tạo deck riêng cho user.
  - Nhờ vậy phân quyền, tiến độ, lịch ôn và việc sửa / xóa thẻ dùng lại nguyên cơ chế deck hiện có. Sửa bản sao không ảnh hưởng thư viện hay người khác.
- **Test:** dữ liệu hợp lệ và đủ 6 trình độ; lọc theo trình độ / tìm kiếm; sao chép giữ đúng thứ tự thẻ; thêm lần hai không tạo bản trùng; các bản sao độc lập với nhau.

## F13 — Khảo sát ban đầu (onboarding) ✅

Sau khi đăng ký (và xác thực email) hoặc đăng nhập Google lần đầu, người học trả lời 4 câu: trình độ hiện tại, mục đích học + trình độ muốn đạt, chủ đề quan tâm, thời gian học mỗi ngày.

- **Bảng `learner_profiles`** (1 dòng / user): lưu nguyên câu trả lời kèm `completed_at` / `skipped_at`. Là dữ liệu đầu vào cho gợi ý bây giờ và cho các chức năng sau (cá nhân hóa, feature cho mô hình, phân tích người dùng thử).
- **Mã cố định** trong `src/lib/schemas.ts`: `LEARNING_GOALS`, `INTERESTS`, `DAILY_MINUTES`. Chỉ thêm mã mới, không đổi tên (dữ liệu cũ tham chiếu tới).
- **Áp vào tài khoản:** `users.level` = trình độ vừa chọn, `daily_new_limit` = số phút (5/10/20/30 → 5/10/20/30 từ mới).
- **`needsOnboarding`** trong `publicUserColumns`: chưa có dòng `learner_profiles`. User cũ trước khi có tính năng này cũng được hỏi một lần. Bỏ qua thì tạo dòng chỉ có `skipped_at`.
- **Gợi ý `GET /library/recommended`:** mỗi bộ thư viện gắn `interests` (trong `data/library/*.ts`). Điểm = độ lệch trình độ (đúng 0, cao hơn 1 bậc 1, thấp hơn 1 bậc 2…) trừ đi điểm thưởng khi trùng chủ đề; mục tiêu cũng suy ra chủ đề (vd `travel` → `travel`, `food`). Bỏ các bộ user đã thêm.
- **Test:** lưu / ghi đè / validate / bỏ qua, gợi ý đúng thứ tự và bỏ bộ đã thêm.

## F10 — Hoàn thiện

- **Hiệu năng:** chạy `EXPLAIN ANALYZE` cho truy vấn danh sách đến hạn và stats, bổ sung index.
- **Bảo mật:** soát phân quyền mọi route, không lộ API key, validate mọi input.
- **Deploy:** gắn custom domain `api.<domain>`; unit và integration test phải xanh mới được deploy.

---

## Lịch (phần API)

| Tuần          | Chức năng  | Backend                                                             | AI/ML                                          | DevOps                           | QA                              |
| ------------- | ---------- | ------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------- | ------------------------------- |
| 26/09 – 04/10 | F0, F1, F2 | Scaffold, schema, auth, hồ sơ                                       | Review schema; prototype `llm-client` + prompt | Neon, Hyperdrive, Workers, CI/CD | Test auth                       |
| 05/10 – 11/10 | F3, F4     | Deck, Card, import CSV                                              | `sm2.ts` + test, `features.ts`                 | Preview deploy                   | Test CRUD, test phân quyền      |
| 12/10 – 18/10 | F5         | Study queue, `POST /reviews`, danh sách đến hạn, **tiến độ cơ bản** | Tích hợp SM-2, `import-duolingo.ts`            | Deploy production + domain       | Test API học, số liệu tiến độ   |
| 19/10 – 25/10 | F6         | Cache, quota, log AI                                                | 2 endpoint AI + prompt                         | Secrets LLM, theo dõi chi phí    | Test với LLM mock               |
| 26/10 – 01/11 | F7, F11    | Scheduler, load weights, cron; **API trắc nghiệm**                  | `hlr.ts`, `train-hlr.ts`                       | GH Actions retrain               | Unit test HLR, test trắc nghiệm |
| 02/11 – 08/11 | F8, F9     | API biểu đồ thống kê                                                | `evaluate.ts`, `ab-report.ts`                  | —                                | Đối chiếu số liệu               |
| 09/11 – 15/11 | F10        | Tối ưu query                                                        | Chạy đánh giá cuối, xuất số liệu               | Deploy cuối                      | Test tổng thể, bảo mật          |

## Rủi ro

| Rủi ro                        | Cách xử lý                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Dữ liệu thật ít (~2–3 tuần)   | Huấn luyện chính bằng dataset Duolingo, dữ liệu thật dùng để đánh giá / tinh chỉnh; ghi rõ giới hạn này trong báo cáo. |
| A/B không đủ ý nghĩa thống kê | Kết quả chính là đánh giá offline (AUC / MAE); A/B là kết quả bổ trợ, kèm khoảng tin cậy.                              |
| Chi phí / độ trễ LLM          | Cache, quota 50 lượt/ngày, dùng model rẻ (Gemini Flash-Lite).                                                          |
| Worker vượt giới hạn CPU      | Không huấn luyện trong Worker; stats tính bằng SQL aggregate.                                                          |
