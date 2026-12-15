# Memora API — Lộ trình chức năng

Các chức năng F0–F18 được dùng chung mã với repo `memora-frontend` (`docs/features.md`). File này chỉ ghi phần **API / DB / AI** của từng chức năng.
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
- **Chốt dùng SM-2 (28/10):** F7–F8 (HLR, A/B) không làm. Thay vào đó AI chấm độ khó của từ (F17) để SM-2 đặt hệ số dễ ban đầu theo từng từ.
- **Bổ sung sau F13:** F14 kiểm tra trình độ, F15 phân loại theo lứa tuổi / cấp độ, F16 gói Premium + dùng thử + VNPay, F17 độ khó của từ do AI chấm, F18 hệ thống quản trị.

**Thứ tự ưu tiên khi trễ lịch:**

| Nhóm                 | Chức năng                                      | Ghi chú                            |
| -------------------- | ---------------------------------------------- | ---------------------------------- |
| Bắt buộc theo đề tài | F1–F5                                          | Gồm tiến độ cơ bản; không được cắt |
| Mở rộng đề tài gợi ý | F11 (trắc nghiệm), F9 (biểu đồ), F14, F15, F17 | F7–F8 không làm (chốt SM-2)        |
| Thương mại hóa       | F16 (Premium, dùng thử, VNPay)                 |                                    |
| Ngoài đề             | F6 (AI sinh nội dung)                          | Cắt đầu tiên nếu thiếu thời gian   |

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
- **App di động:** `/auth/mobile/login`, `/auth/mobile/refresh`, `/auth/mobile/logout` trả / nhận token qua JSON, access token gửi bằng header `Authorization: Bearer`. Refresh trúng grace trả **409** `refresh_in_progress` (không phải 401), app chỉ nên chạy một lần refresh tại một thời điểm. Đăng nhập Google qua `/auth/mobile/google`: app gửi ID token xin bằng Web Client ID (`GOOGLE_CLIENT_ID`), server tự kiểm tra chữ ký theo JWKS của Google. Link trong email xác thực / đặt lại mật khẩu luôn là trang web (`APP_URL/...`, https), kể cả khi đăng ký từ app: deep link `memora://` bị nhiều ứng dụng email chặn.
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
- **AI chấm độ khó của từ:** xem F17 (chạy nền, không tính vào quota 50 lượt).
- **Premium (F16):** `POST /ai/autofill` và `POST /ai/text-to-deck` cần Premium hoặc còn dùng thử; `GET /ai/quota` miễn phí.
- **Test:** `test/ai.test.ts`, Gemini giả lập bằng `mockGemini()` / `geminiJson()` trong `test/fakes.ts`: thành công + tính lượt, trúng cache (kể cả khác hoa thường, người học khác), JSON hỏng, sai schema, 429 rồi thành công, hết quota, validate input.

## F7 — Adaptive Spaced Repetition (HLR) — không làm (chốt SM-2)

> **Không làm.** Ngày 28/10 nhóm chốt dùng SM-2 cho lịch ôn; độ khó của từ do AI chấm (F17) được đưa vào hệ số dễ ban đầu của SM-2. Phần dưới và [hlr.md](hlr.md) giữ lại làm tài liệu thiết kế cho hướng phát triển sau. `review_logs` vẫn ghi đủ các cột feature nên có thể làm lại khi cần.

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

## F8 — Đánh giá & A/B — không làm (chốt SM-2)

> **Không làm**, đi cùng F7.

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
  - `npm run db:seed:library` chỉ thêm bộ có `slug` chưa tồn tại (từ F18, admin sửa thư viện trong DB nên seed không ghi đè / xóa); `-- --reset` ghi đè các bộ trong `data/library` bằng dữ liệu trong code.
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

## F14 — Kiểm tra trình độ ✅

Dành cho người học không tự xác định được trình độ: bài trắc nghiệm từ vựng "chọn nghĩa đúng", khó dần từ A1 đến C2.

- **Câu hỏi:** `GET /placement-test` lấy ngẫu nhiên `QUESTIONS_PER_LEVEL = 5` từ ở mỗi trình độ trong thư viện bộ từ mẫu (F12), bỏ `idiom` / `phrase`.
  - Mỗi câu có 4 nghĩa: 1 đúng và 3 nhiễu cùng trình độ, không trùng nhau.
  - **Không gửi đáp án** xuống client.
- **Chấm:** `POST /placement-test` nhận `{answers: [{id, answer | null}]}`; `null` nghĩa là "Tôi không biết". Nghĩa được chuẩn hóa (hoa thường, khoảng trắng) trước khi so.
  - Một trình độ đạt khi đúng ít nhất `PASS_MARK = 3` câu (hoặc đúng tất cả, nếu trình độ đó có ít câu hơn).
  - Kết quả là trình độ cao nhất mà **mọi** trình độ từ A1 tới nó đều đạt, tối thiểu A1.
  - Gặp trình độ không có câu trả lời nào thì dừng xét, nên frontend được phép dừng bài sớm.
  - Kết quả lưu vào `placement_results` (điểm từng trình độ ở `by_level`). API **không** tự đổi `users.level`: người học xác nhận rồi mới lưu, qua khảo sát F13 hoặc `PATCH /me`.
- **Miễn phí.** Làm được cả khi chưa xong khảo sát ban đầu.
- **Test:**
  - `levelFromScores` (unit).
  - `test/placement.test.ts`: câu hỏi đủ các trình độ và không lộ đáp án; chấm và lưu kết quả; validate input; yêu cầu đăng nhập.

## F15 — Phân loại từ vựng theo lứa tuổi và cấp độ ✅

- **Nhóm tuổi:** `AGE_GROUPS = kids | teens | adults` (6–11, 12–17, từ 18 tuổi) trong `src/lib/schemas.ts`.
  - Mỗi bộ thư viện có `ageGroups` (trong `data/library/*.ts`, cột `library_decks.age_groups text[]`). `validateLibrary()` kiểm tra mã hợp lệ và có ít nhất 1 nhóm.
  - Gắn `kids` cho các bộ A1 và các chủ đề quen thuộc ở A2. Các bộ về công việc, kinh tế, chính trị không gắn `teens`.
  - Khảo sát ban đầu hỏi thêm nhóm tuổi (`learner_profiles.age_group`; với API thì không bắt buộc).
- **Lọc và gợi ý:** `GET /library?level=&age=`. `GET /library/recommended` chỉ gợi ý bộ hợp với nhóm tuổi trong hồ sơ.
- **Cấp độ của từng từ:** AI ước tính trình độ CEFR của mỗi từ cùng lúc với chấm độ khó (F17), trả ở `wordLevel` để lọc và sắp xếp từ trong deck.
- **Test:** lọc thư viện theo nhóm tuổi; gợi ý chỉ trong nhóm tuổi của hồ sơ (`test/library.test.ts`).

## F16 — Gói Premium, dùng thử và thanh toán VNPay ✅

Mô hình freemium: học và ôn flashcard luôn miễn phí, các tính năng nâng cao cần Premium.

| Tính năng                                                                                                                                                | Miễn phí                            | Premium (mặc định 99.000đ / 30 ngày) |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------ |
| Flashcard, lịch ôn SM-2, nhập CSV, kiểm tra trình độ, `stats/overview`                                                                                   | ✓                                   | ✓                                    |
| Số bộ từ tự tạo                                                                                                                                          | tối đa `freeDeckLimit` (mặc định 3) | không giới hạn                       |
| AI (`POST /ai/*`), trắc nghiệm (`GET /decks/:id/quiz`), thêm bộ thư viện (`POST /library/:id/add`), biểu đồ (`stats/timeline`, `stats/forgetting-curve`) | —                                   | ✓                                    |

- **Quyền truy cập** (`src/services/premium.ts`):
  - Có quyền Premium khi `premium_until > now()` **hoặc** đã làm khảo sát ban đầu (F13, làm hoặc bỏ qua) và còn thời gian dùng thử.
  - Chưa làm khảo sát thì dùng thử chưa bắt đầu: heartbeat không tính giờ, tính năng Premium trả 402, giới hạn bộ từ như gói miễn phí. `trialSecondsLeft` vẫn trả số giây còn lại, nên client tính quyền bằng `isPremium || (!needsOnboarding && trialSecondsLeft > 0)`. Web không bị ảnh hưởng vì middleware bắt làm khảo sát trước.
  - Endpoint Premium dùng middleware `requirePremium`; không đủ quyền thì trả **402** `premium_required`.
  - Không có Premium mà tạo bộ từ thứ 4 thì trả **402** `free_deck_limit`. Ai đã có nhiều hơn 3 bộ vẫn giữ nguyên, chỉ không tạo thêm được.
- **Dùng thử 10 phút sử dụng** (cấu hình `trialMinutes`, mặc định 10): tính theo thời gian thật sự dùng app, không phải 10 phút kể từ lúc đăng ký.
  - Frontend gửi `POST /me/trial/heartbeat` mỗi 30 giây khi tab đang mở.
  - Mỗi nhịp, server cộng khoảng thời gian kể từ nhịp trước, tối đa 60 giây. Hai nhịp cách nhau quá 2 phút thì coi như người học đã rời app và không tính khoảng nghỉ đó. Chỉ dùng một câu `UPDATE`, không cần khóa.
  - Mỗi lần gọi endpoint Premium trong lúc dùng thử cũng được tính như một nhịp. Vì vậy gọi API trực tiếp mà không gửi heartbeat vẫn bị trừ thời gian.
  - `publicUserColumns` trả thêm `isPremium`, `premiumUntil`, `trialSecondsLeft`.
- **Tạo đơn VNPay** (API v2.1.0, `src/lib/vnpay.ts` và `src/services/billing.ts`): `POST /billing/checkout` tạo đơn trong bảng `payments` (trạng thái `pending`, `txn_ref` duy nhất) rồi trả URL thanh toán đã ký.
  - Cách ký: sắp xếp tham số theo key, encode giống `urlencode` (khoảng trắng thành `+`), rồi `vnp_SecureHash = HMAC-SHA512(hash secret, chuỗi đó)` bằng `crypto.subtle`.
  - `vnp_Amount` bằng số tiền × 100. Ngày giờ theo GMT+7. Đơn hết hạn sau 15 phút.
  - Return URL là `APP_URL/billing/return`. App di động gửi `{platform: 'mobile'}`: Return URL là `APP_URL/api/v1/billing/vnpay/mobile-redirect` (qua proxy của frontend), trang này chuyển sang deep link `memora://billing/return?vnp_*`; app gọi `/billing/vnpay/return` để xác nhận, hoặc `/billing/payments/:txnRef` để xem trạng thái.
- **Xác nhận đơn** (`confirmVnpayPayment()`): kiểm tra theo thứ tự VNPay yêu cầu, mỗi bước sai trả một mã riêng.
  - Chữ ký (`97`) → đơn tồn tại (`01`) → số tiền (`04`) → đơn chưa xác nhận (`02`) → ghi kết quả (`00`).
  - Thanh toán thành công khi `vnp_ResponseCode = 00` và `vnp_TransactionStatus = 00`. Khi đó cộng 30 ngày vào `premium_until` (còn hạn thì cộng nối tiếp), trong cùng transaction với việc cập nhật đơn.
- **Hai đường xác nhận:**
  - **IPN** `GET /billing/vnpay/ipn`: VNPay gọi thẳng server. Không cần đăng nhập, luôn trả `{RspCode, Message}`.
  - **Return** `GET /billing/vnpay/return`: khi trình duyệt quay về. Cần đăng nhập, chỉ trả đơn của chính user đó.
  - Đơn chỉ được cập nhật khi `status = 'pending'`, nên IPN và return tới cùng lúc vẫn chỉ cộng Premium một lần.
  - Khi dev, VNPay không gọi được IPN về localhost, nên return URL là đường xác nhận chính.
- **Cấu hình:** chưa đặt `VNPAY_TMN_CODE` / `VNPAY_HASH_SECRET` thì checkout trả **503** `payment_unavailable`. Hiện đang dùng sandbox (`VNPAY_PAYMENT_URL` trong `wrangler.jsonc`).
- **Tài khoản demo** có Premium 1 năm (`db:seed`).
- **Từ F18:** giá, số ngày mỗi lần mua, thời gian dùng thử, giới hạn bộ từ miễn phí là cấu hình runtime do admin chỉnh (xem F18 đợt 3), không còn là hằng số.
- **Test** (`test/billing.test.ts`):
  - Dùng thử: heartbeat với nhịp gần / xa, tối đa 60 giây mỗi nhịp, không âm; gọi tính năng Premium cũng tính giờ; chưa làm khảo sát thì không tính giờ và không có quyền dùng thử.
  - Quyền: 402 cho từng tính năng khi hết dùng thử; giới hạn 3 bộ; Premium hết hạn.
  - Checkout: URL được ký đúng; Return URL theo `platform`; trang `mobile-redirect` chỉ chuyển tham số `vnp_*`.
  - IPN: thành công thì cộng đúng 30 ngày và chỉ một lần; mua tiếp thì cộng nối tiếp; chữ ký sai, dữ liệu bị sửa, sai số tiền, đơn không tồn tại; thanh toán thất bại.
  - Return URL: xác nhận được khi IPN chưa tới; user khác nhận 404.

## F17 — Độ khó của từ do AI chấm ✅

Vì đã chốt SM-2 (không làm HLR), độ khó của từ được đưa thẳng vào SM-2 để từ khó được ôn dày hơn ngay từ đầu.

- **Chấm điểm** (`src/services/difficulty.ts`): Gemini chấm mỗi từ `score` từ 1 (rất dễ) đến 10 (rất khó) đối với người Việt học tiếng Anh, kèm trình độ CEFR ước tính.
  - Gọi theo lô 40 từ, `temperature 0`. Kết quả lưu vào `word_difficulty` (khóa là `word` đã chuẩn hóa + `language`) và **dùng chung** cho mọi người học, nên mỗi từ chỉ chấm một lần.
  - Chạy nền bằng `waitUntil` sau khi thêm thẻ, nhập CSV hoặc thêm bộ thư viện: không làm chậm request và không tính vào quota AI.
  - Lỗi thì bỏ qua; thẻ vẫn dùng SM-2 mặc định. Mỗi lần chấm đều ghi `ai_generation_logs` (task `difficulty`).
  - Model đôi khi viết lại từ (vd bỏ dấu gạch), nên khi model trả đủ số từ thì ghép kết quả theo vị trí; nếu không thì ghép theo từ.
  - `npm run db:score-difficulty` chấm bù các từ còn thiếu (trong cả `cards` và `library_cards`).
- **Dùng trong SM-2:** lần ôn đầu tiên của thẻ bắt đầu với `EF₀ = clamp(2,5 − 0,1·(score − 5), 2,0, 2,9)` thay vì 2,5.
  - Code ở `initialState()` trong `src/srs/sm2.ts`; giải thích ở [sm2.md](sm2.md) mục 4.
  - Từ chưa có điểm thì dùng 2,5.
- **Hiển thị:** `difficulty` và `wordLevel` trả kèm mỗi thẻ ở `GET /decks/:id/cards` (left join `word_difficulty`), để frontend hiện nhãn, lọc theo trình độ và sắp xếp theo độ khó.
- **Test:**
  - Unit: `initialState()`.
  - `test/difficulty.test.ts`: thẻ mới được chấm nền và trả kèm độ khó; cả lô chỉ một lần gọi, không tính vào lượt AI, có log; từ khó bắt đầu với EF thấp hơn.

## F18 — Hệ thống quản trị (admin) ✅

Làm theo 3 đợt: đợt 1 (nền tảng, tổng quan, người dùng, doanh thu), đợt 2 (nội dung), đợt 3 (hệ thống). Cả ba đã xong.

Quyết định đã chốt (28/10):

- Chỉ có một vai trò quản trị là `admin`.
- Thư viện bộ từ chuyển sang lưu trong DB để admin sửa được (đợt 2).
- Cho phép chỉnh cấu hình runtime: giá, dùng thử, quota (đợt 3).
- Khóa tài khoản có hiệu lực ngay lập tức.

### Đợt 1 — Nền tảng, tổng quan, người dùng, doanh thu ✅

- **Phân quyền:**
  - Cột `users.role` (`user` \| `admin`).
  - `requireAuth` đọc dòng `users` theo khóa chính ở mỗi request, lấy `role` gán vào `c.var.userRole`. Nhờ đó gỡ quyền hay khóa tài khoản có hiệu lực ngay, không đợi access token (15 phút) hết hạn.
  - `requireAdmin` trả **403** `forbidden` với người không phải admin.
- **Admin mặc định:** biến `ADMIN_EMAILS` trong `wrangler.jsonc`, nhiều email cách nhau bằng dấu phẩy (hiện `ct03dev@gmail.com`, `ctchannel89@gmail.com`; so sánh không phân biệt hoa thường). Tài khoản có email trong danh sách được tự nâng lên admin ngay khi email đã xác thực (lần gọi API đầu tiên sau khi đăng nhập).
  - Không khóa, không gỡ quyền, không xóa được các tài khoản này (400 `cannot_modify_owner`).
  - Admin cũng không thao tác được trên chính mình (400 `cannot_modify_self`).
  - Khi dev, `db:seed` tạo sẵn cả hai tài khoản, mật khẩu `admin1234`.
- **Khóa tài khoản** (`users.locked_at`, `locked_reason`):
  - Khi khóa, thu hồi mọi refresh token. `requireAuth` trả 401 cho access token còn hạn, nên với người dùng thì giống hết phiên.
  - Mọi đường tạo phiên mới (`issueSession()`: đăng nhập, xác thực email, Google, refresh) trả **403** `account_locked`. Đăng nhập Google thì chuyển về `/login?error=account_locked`.
- **Nhật ký quản trị** (`admin_audit_logs`): mọi thao tác ghi dữ liệu gọi `audit()` trong cùng transaction, lưu admin, hành động, đối tượng, dữ liệu trước / sau và lý do.
- **Tổng quan:**
  - `GET /admin/overview`:
    - Người dùng: tổng, mới trong 7 / 30 ngày, đã xác thực, bị khóa, đang Premium, còn dùng thử.
    - Người học hoạt động trong 24 giờ / 7 ngày / 30 ngày, tính theo `review_logs`.
    - Doanh thu tháng này / tháng trước / tổng.
    - Lượt AI, lỗi và token hôm nay.
  - `GET /admin/overview/timeline?days`: đăng ký, người học, doanh thu theo từng ngày.
  - Mốc ngày / tháng theo múi giờ của admin đang xem.
- **Người dùng:**
  - `GET /admin/users`: tìm theo email / tên, lọc gói / xác thực / khóa / vai trò, sắp xếp, phân trang.
  - `GET /admin/users/:id`: thông tin, khảo sát, kết quả kiểm tra trình độ, bộ từ, hoạt động, thanh toán, lượt AI, nhật ký quản trị.
  - Thao tác (đều bắt buộc có lý do khi thay đổi gói hoặc khóa):
    - cấp / gia hạn Premium N ngày (cộng nối tiếp), thu hồi Premium;
    - đặt thời gian dùng thử còn lại N phút (0–1.440; `trial_used_seconds` được phép âm);
    - khóa / mở khóa, đăng xuất mọi thiết bị;
    - xác thực email thủ công;
    - đổi vai trò;
    - xóa tài khoản (phải gõ lại email).
  - **Giữ giao dịch khi xóa user:** `payments.user_id` đổi sang `ON DELETE SET NULL` để giữ lịch sử doanh thu.
- **Doanh thu:**
  - `GET /admin/revenue?days`:
    - Doanh thu, số đơn thành công / thất bại / hủy (mã `24`) / hết hạn.
    - Người trả tiền, mua lần đầu so với gia hạn, doanh thu trung bình mỗi người, tỉ lệ thành công.
    - Tỉ lệ chuyển đổi (người đăng ký trong kỳ đã trả tiền).
    - Doanh thu theo ngày; Premium hết hạn trong 7 ngày tới.
  - `GET /admin/payments`: lọc trạng thái / email hoặc mã đơn / khoảng ngày. Đơn `pending` quá 15 phút hiển thị là `expired`.
  - `GET /admin/payments/export`: xuất CSV (`toCsv()`: có BOM để Excel đọc đúng tiếng Việt, chặn CSV injection), tối đa 10.000 dòng.
- **Index:** thêm `review_logs(reviewed_at)` cho các thống kê trên toàn bộ người dùng.
- **Test** (`test/admin.test.ts`):
  - Phân quyền 401 / 403; admin mặc định tự được nâng quyền (mọi email trong danh sách, không phân biệt hoa thường) và không bị khóa / gỡ quyền; không tự thao tác trên mình.
  - Tìm kiếm / lọc; cấp / thu hồi Premium, cấp dùng thử kèm nhật ký.
  - Khóa chặn ngay phiên hiện tại, đăng nhập lại và refresh; mở khóa.
  - Đổi vai trò có hiệu lực ngay.
  - Xóa (sai email, giữ giao dịch).
  - Tổng quan, doanh thu, CSV, đơn hết hạn.
  - Unit: `toCsv`.

### Đợt 2 — Nội dung ✅

- **Thư viện bộ từ lưu trong DB** (`src/services/admin/library.ts`, `src/routes/admin-content.ts`):
  - Admin tạo / sửa / xóa bộ; thêm / sửa / xóa thẻ (chống trùng từ như deck thường, 409 `card_duplicate`); đổi slug (409 `slug_taken` nếu trùng), trình độ, lứa tuổi, chủ đề, giọng, thứ tự.
  - **Ẩn / hiện bộ** (`library_decks.is_published`): bộ ẩn không có trong `GET /library`, `/library/recommended`, bài kiểm tra trình độ; `GET /library/:id` và `POST /library/:id/add` trả 404. Bộ mới mặc định ẩn.
  - Xóa bộ: thẻ bị xóa theo; deck người dùng đã sao chép vẫn giữ (`source_library_deck_id = null`).
  - Từ mới thêm vào thư viện được AI chấm độ khó ở nền (`scoreWordsInBackground()`).
  - Danh sách cho admin có `addCount` (số người đã thêm bộ), sắp xếp theo số người thêm.
  - **`data/library` chỉ còn là dữ liệu khởi tạo:** `seedLibrary()` chỉ thêm bộ có slug chưa tồn tại, không ghi đè và không xóa (kể cả bộ admin tạo). `npm run db:seed:library -- --reset` ghi đè các bộ có trong `data/library` bằng dữ liệu trong code.
- **Độ khó của từ** (`src/services/admin/words.ts`):
  - Tìm / lọc (trình độ, nguồn AI hay sửa tay) / sắp xếp; phân bố điểm 1–10; số thẻ đang dùng mỗi từ.
  - Sửa tay (`PUT /admin/words`): `word_difficulty.source = 'manual'`; AI chấm nền bỏ qua từ đã có điểm nên không ghi đè.
  - Chấm lại (`POST /admin/words/rescore`): xóa điểm cũ rồi gọi AI ngay (đồng bộ). AI lỗi / quá thời gian / đang tắt thì từ tạm không có điểm (thẻ mới dùng EF mặc định).
  - **Từ hay bị quên** (`GET /admin/words/forgotten`): tỉ lệ lượt ôn "chưa nhớ" trên mọi người học, bỏ lần ôn đầu tiên, tối thiểu N lượt.
- **Kết quả AI đã cache** (`src/services/admin/ai.ts`): tìm trong nội dung (`response::text`), xem, xóa kết quả sai để lần sau AI sinh lại.
- **Phân bố trình độ** theo lần kiểm tra trình độ gần nhất của mỗi người: thêm vào `GET /admin/overview` (`placement`).
- **Admin bỏ qua chặn Premium** (`requirePremium`): dùng được AI khi soạn thư viện, không bị tính giờ dùng thử.

### Đợt 3 — Hệ thống ✅

- **Cấu hình runtime** (`src/services/settings.ts`, bảng `app_settings`, mỗi khóa một dòng, kiểm tra bằng zod; khóa thiếu / hỏng dùng mặc định):

  | Khóa                                                | Mặc định   | Ảnh hưởng                                                                                        |
  | --------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------ |
  | `premiumPriceVnd`, `premiumDays`                    | 99.000, 30 | Giá và số ngày của đơn tạo sau khi lưu (chốt vào `payments.amount`, `payments.days`)             |
  | `trialMinutes`                                      | 10         | Áp dụng cho mọi tài khoản chưa mua (đọc thẳng trong SQL qua `trialSecondsSql`); 0 = tắt dùng thử |
  | `freeDeckLimit`                                     | 3          | Giới hạn bộ từ gói miễn phí                                                                      |
  | `aiDailyLimit`, `aiEnabled`                         | 50, bật    | Quota AI mỗi ngày; tắt thì mọi tính năng AI trả 503 `ai_unavailable` và không chấm độ khó        |
  | `aiInputPricePerMillion`, `aiOutputPricePerMillion` | 0, 0       | Đơn giá token (USD / 1 triệu) để ước tính chi phí; 0 = chưa đặt                                  |
  | `announcement`                                      | tắt        | Banner `{active, message, tone}` cho mọi người dùng                                              |
  - Đọc trong JS qua `getSettings()` (cache 30 giây trong isolate; lưu thì xóa cache của isolate đó, isolate khác thấy giá trị mới trong ≤ 30 giây).
  - `GET /settings/public` (không cần đăng nhập) cho frontend: giá, số ngày, dùng thử, giới hạn, quota, bật AI, banner (không có đơn giá token).
  - Mỗi lần đổi ghi nhật ký `setting.update` với giá trị trước / sau; lưu giá trị không đổi thì không ghi.
  - Các hằng số cũ (`PREMIUM_PRICE_VND`, `TRIAL_SECONDS`, `FREE_DECK_LIMIT`) đã bỏ; `AI_DAILY_LIMIT` chỉ còn là mặc định.

- **Trạng thái hệ thống** (`GET /admin/system`): kết nối và phiên bản DB, biến bắt buộc còn thiếu (`REQUIRED_CONFIG`), Gemini / Resend / Google / VNPay đã cấu hình chưa (chỉ trả cờ, không trả secret), số dòng ước tính của các bảng chính (`pg_class.reltuples`).
- **Log AI:** `GET /admin/ai-logs` (lọc tác vụ / kết quả) và `GET /admin/ai-logs/summary?days` (theo tác vụ: lượt gọi, có sẵn, lỗi, token, độ trễ trung bình, chi phí ước tính).
- **Nhật ký quản trị:** `GET /admin/audit-logs` lọc thêm theo loại đối tượng (`targetType`: user, library_deck, word, ai_cache, setting…).
- **Test** (`test/admin-content.test.ts`):
  - Thư viện: tạo bộ ẩn, trùng slug, thêm / trùng / sửa / xóa thẻ, người học không thấy bộ ẩn, xuất bản rồi thêm được, xóa bộ thì bản sao của người học còn, nhật ký đủ thao tác; danh sách admin, validate.
  - Từ vựng: sửa tay không bị AI ghi đè, chấm lại về điểm AI, từ không có điểm → 404; từ hay bị quên.
  - Kết quả AI: tìm, xóa, xóa lần hai 404, nhật ký.
  - Cấu hình: banner có hiệu lực ngay ở API công khai, validate, không ghi nhật ký khi giá trị không đổi. Test API chạy song song trên cùng DB nên chỉ đổi banner (khóa không test nào khác dựa vào); hiệu lực của giá / dùng thử kiểm tra bằng E2E (chạy tuần tự).
  - Trạng thái hệ thống, log AI; user thường bị 403; admin bỏ qua chặn Premium.
  - Unit: `resolveSettings` (khóa hỏng / không biết dùng mặc định).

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
