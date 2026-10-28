# Deploy memora-api

Chỉ có một môi trường là **production**: Worker `api`, URL https://api.memora-2ba.workers.dev. Không có staging.

Pipeline: [.github/workflows/ci-cd.yml](../.github/workflows/ci-cd.yml)

| Sự kiện         | Việc                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------ |
| Pull request    | lint, typecheck, test (Postgres 18 chạy dạng service)                                      |
| Push vào `main` | check → migrate DB → seed thư viện bộ từ mẫu → deploy Worker `api` → kiểm tra `/v1/health` |

Bước seed thư viện chỉ **thêm** bộ từ mẫu có slug chưa tồn tại (F18): chỉnh sửa của admin trên production không bị ghi đè hay xóa. Muốn áp lại dữ liệu trong `data/library` thì chạy tay `npm run db:seed:library -- --reset` với `DATABASE_URL` của production.

## Thiết lập một lần

### 1. Postgres

Tạo một database production (vd Neon). Lấy **connection string trực tiếp**, không dùng pooled.

### 2. Hyperdrive

```bash
npx wrangler login
npx wrangler hyperdrive create memora --connection-string="postgres://..."
```

Dán `id` nhận được vào `hyperdrive[0].id` trong `wrangler.jsonc`. Nếu vẫn để id toàn số 0, bước `Check Hyperdrive id` trong CI sẽ dừng deploy.

### 3. Cloudflare API token

Vào Cloudflare Dashboard → My Profile → API Tokens, tạo token từ template **Edit Cloudflare Workers** và thêm quyền **Account › Hyperdrive › Read**.

### 4. Resend (gửi email)

1. Tạo API key tại resend.com → API Keys.
2. **Verify domain** tại resend.com/domains (thêm bản ghi DNS). Khi chưa verify, Resend chỉ cho gửi từ `onboarding@resend.dev` và **chỉ tới email của chủ tài khoản**. Người dùng khác sẽ không nhận được email xác thực.
3. `EMAIL_FROM` (bước 7) phải là địa chỉ thuộc domain đã verify.

### 5. Google OAuth

1. Google Cloud Console → APIs & Services → **OAuth consent screen**: điền tên app và email hỗ trợ; scope chỉ cần `openid`, `email`, `profile`.
2. **Credentials → Create credentials → OAuth client ID → Web application**, thêm **Authorized redirect URIs**:
   - `http://localhost:4321/api/v1/auth/google/callback` (dev)
   - `<APP_URL>/api/v1/auth/google/callback` (production, `APP_URL` là URL frontend)
3. Client ID và Client secret đặt trên Cloudflare (bước 7).

`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` còn trống thì nút Google chỉ chuyển về `/login?error=google_unavailable`, các chức năng khác vẫn chạy.

### 6. GitHub

GitHub chỉ giữ những gì CI cần để migrate và deploy. Tất cả là **Repository secrets** (Settings → Secrets and variables → Actions), không dùng Environments:

| Secret                  | Giá trị                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`  | Token ở bước 3                                                                                     |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID của Cloudflare                                                                          |
| `DATABASE_URL`          | Connection string trực tiếp của DB production, dùng cho `drizzle-kit migrate` và `db:seed:library` |

### 7. Biến runtime trên Cloudflare

Các giá trị Worker cần lúc chạy **không** nằm trong `wrangler.jsonc` hay GitHub mà đặt thẳng trên Cloudflare: Dashboard → Workers & Pages → Worker `api` → **Settings → Variables and Secrets**.

| Tên                    | Loại   | Bắt buộc | Giá trị                                                                                                                            |
| ---------------------- | ------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`           | Secret | ✔        | Chuỗi ngẫu nhiên ≥ 32 ký tự (`openssl rand -base64 48`)                                                                            |
| `APP_URL`              | Text   | ✔        | URL frontend, không có `/` ở cuối (link trong email, redirect của Google)                                                          |
| `EMAIL_FROM`           | Text   | ✔        | vd `Memora <no-reply@your-domain>`, domain đã verify trên Resend                                                                   |
| `RESEND_API_KEY`       | Secret | ✔        | API key của Resend                                                                                                                 |
| `GOOGLE_CLIENT_ID`     | Text   |          | Client ID của OAuth client Google                                                                                                  |
| `GOOGLE_CLIENT_SECRET` | Secret |          | Client secret của OAuth client Google                                                                                              |
| `LLM_API_KEY`          | Secret |          | API key Gemini (Google AI Studio). Trống thì tính năng AI (F6) báo "chưa được bật"; model đặt ở `LLM_MODEL` trong `wrangler.jsonc` |
| `VNPAY_TMN_CODE`       | Text   |          | Mã website (TMN code) của VNPay. Trống thì nút thanh toán Premium (F16) bị khóa, checkout trả 503 `payment_unavailable`            |
| `VNPAY_HASH_SECRET`    | Secret |          | Chuỗi bí mật ký dữ liệu (HMAC-SHA512) của VNPay                                                                                    |

Secret cũng đặt được bằng CLI: `npx wrangler secret put JWT_SECRET`. Biến dạng Text thì đặt trên Dashboard.

**VNPay (F16):**

- Đang dùng **sandbox**: đăng ký tại https://sandbox.vnpayment.vn/devreg, TMN code và hash secret được gửi qua email. URL cổng thanh toán là `VNPAY_PAYMENT_URL` trong `wrangler.jsonc` (sandbox: `https://sandbox.vnpayment.vn/paymentv2/vpcpay.html`).
- Trong trang quản trị merchant của VNPay, khai báo **IPN URL** `https://api.memora-2ba.workers.dev/v1/billing/vnpay/ipn`. Return URL không cần khai báo: API gửi kèm mỗi đơn (`APP_URL/billing/return`).
- Thẻ test sandbox (ngân hàng NCB): `9704198526191432198`, tên `NGUYEN VAN A`, ngày phát hành `07/15`, OTP `123456`.
- Lên thanh toán thật: đổi `VNPAY_PAYMENT_URL` sang `https://pay.vnpay.vn/vpcpay.html` và đặt TMN code / hash secret thật trên Dashboard.

**Admin mặc định (F18):** `ADMIN_EMAILS` (`ct03dev@gmail.com,ctchannel89@gmail.com`, cách nhau bằng dấu phẩy) khai báo trong `wrangler.jsonc`, không đặt trên Dashboard. Trên production, đăng ký tài khoản bằng một trong các email này (hoặc đăng nhập Google) và xác thực email là thành admin; trang quản trị ở `/admin`. Các tài khoản này không bị khóa, gỡ quyền hay xóa từ trang quản trị. Thêm / bớt admin mặc định thì sửa biến này rồi deploy (admin khác thì cấp quyền ngay trên trang quản trị).

**Deploy không làm thay đổi các giá trị này:**

- Secrets không bao giờ bị `wrangler deploy` ghi đè hay xóa.
- Biến Text được giữ nhờ `"keep_vars": true` trong `wrangler.jsonc`. Các biến khai báo trong `wrangler.jsonc` (`APP_ENV`, `LLM_MODEL`, `VNPAY_PAYMENT_URL`, `ADMIN_EMAILS`) luôn lấy giá trị trong file khi deploy, nên đừng đặt chúng trên Dashboard (sẽ bị ghi đè).
- Muốn đổi giá trị thì sửa trên Dashboard. Sửa xong Cloudflare tạo phiên bản mới của Worker, không cần deploy lại.

**Kiểm tra:** `GET /v1/health` trả **503** `{ "status": "misconfigured", "missing": [...] }` nếu còn thiếu biến bắt buộc (chỉ trả tên, không trả giá trị). CI gọi endpoint này ngay sau khi deploy, nên thiếu biến thì job deploy báo đỏ.

**Lần deploy đầu tiên:** nếu Worker `api` chưa tồn tại thì chưa đặt biến được. Có thể để CI deploy trước (bước kiểm tra sẽ báo đỏ), đặt biến trên Dashboard, rồi chạy lại job.

## Phát hành

Merge / push vào `main` là lên production.

**Deploy API trước frontend:** Worker frontend có Service Binding tới Worker `api`, nên Worker API phải tồn tại trước.
