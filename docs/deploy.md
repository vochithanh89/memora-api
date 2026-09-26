# Deploy memora-api

Pipeline: [.github/workflows/ci-cd.yml](../.github/workflows/ci-cd.yml)

| Sự kiện                     | Việc                                                     |
| --------------------------- | -------------------------------------------------------- |
| Pull request                | lint, typecheck, test (Postgres 18 chạy dạng service)    |
| Push vào `main`             | check → migrate DB staging → deploy `memora-api-staging` |
| Push tag `v*` (vd `v0.1.0`) | check → migrate DB production → deploy `memora-api`      |

## Thiết lập một lần

### 1. Postgres

Tạo hai database, ví dụ trên Neon gồm branch `staging` và `main`. Lấy **connection string trực tiếp**, không dùng pooled.

### 2. Hyperdrive

```bash
npx wrangler login
npx wrangler hyperdrive create memora-staging --connection-string="postgres://..."
npx wrangler hyperdrive create memora-prod    --connection-string="postgres://..."
```

Dán hai `id` nhận được vào `wrangler.jsonc`:

- `env.staging.hyperdrive[0].id` cho staging.
- `hyperdrive[0].id` ở top-level cho production.

Nếu vẫn để id toàn số 0, bước `Check Hyperdrive id` trong CI sẽ dừng deploy.

### 3. Cloudflare API token

Vào Cloudflare Dashboard → My Profile → API Tokens, tạo token từ template **Edit Cloudflare Workers** và thêm quyền **Account › Hyperdrive › Read**.

### 4. Resend (gửi email)

1. Tạo API key tại resend.com → API Keys.
2. **Verify domain** tại resend.com/domains (thêm bản ghi DNS). Khi chưa verify, Resend chỉ cho gửi từ `onboarding@resend.dev` và **chỉ tới email của chủ tài khoản**. Người dùng khác sẽ không nhận được email xác thực.
3. Sửa `EMAIL_FROM` trong `wrangler.jsonc` (top-level và `env.staging`) thành địa chỉ thuộc domain đã verify.

### 5. Google OAuth

1. Google Cloud Console → APIs & Services → **OAuth consent screen**: điền tên app và email hỗ trợ; scope chỉ cần `openid`, `email`, `profile`.
2. **Credentials → Create credentials → OAuth client ID → Web application**, thêm **Authorized redirect URIs**:
   - `http://localhost:4321/api/v1/auth/google/callback` (dev)
   - `<APP_URL staging>/api/v1/auth/google/callback`
   - `<APP_URL production>/api/v1/auth/google/callback`
3. Dán Client ID vào `GOOGLE_CLIENT_ID` trong `wrangler.jsonc` (không phải secret); Client secret đặt thành secret `GOOGLE_CLIENT_SECRET` (bước 6).
4. Cập nhật `APP_URL` trong `wrangler.jsonc` thành domain thật của frontend. Link trong email và redirect của Google đều dùng giá trị này.

`GOOGLE_CLIENT_ID` còn trống thì nút Google chỉ chuyển về `/login?error=google_unavailable`, các chức năng khác vẫn chạy.

### 6. GitHub

Ở mục Settings → Secrets and variables → Actions:

- **Repository secrets:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.

Ở mục Settings → Environments, tạo hai environment `staging` và `production`. Mỗi environment có các secret sau:

| Secret                 | Giá trị                                                     |
| ---------------------- | ----------------------------------------------------------- |
| `DATABASE_URL`         | Connection string trực tiếp, dùng cho `drizzle-kit migrate` |
| `JWT_SECRET`           | Chuỗi ngẫu nhiên ≥ 32 ký tự (`openssl rand -base64 48`)     |
| `LLM_API_KEY`          | API key của Gemini / OpenAI (để trống cho tới F6)           |
| `RESEND_API_KEY`       | API key của Resend                                          |
| `GOOGLE_CLIENT_SECRET` | Client secret của OAuth client Google                       |

Có thể bật **Required reviewers** cho environment `production` để phải duyệt trước khi deploy.

## Phát hành production

```bash
git tag v0.1.0 && git push origin v0.1.0
```

**Deploy API trước frontend:** Worker frontend có Service Binding tới `memora-api` / `memora-api-staging`, nên Worker API phải tồn tại trước.
