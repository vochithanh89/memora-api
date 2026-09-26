import type { EmailMessage } from '../lib/email'

// Email HTML dùng bảng + style inline để hiển thị ổn trên Gmail / Outlook.
const BRAND = '#3a6ff0'

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

function layout(opts: {
  heading: string
  intro: string
  button: string
  url: string
  note: string
}) {
  return `<!doctype html>
<html lang="vi">
  <body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:32px">
          <tr><td style="font-size:20px;font-weight:700;color:${BRAND};padding-bottom:24px">Memora</td></tr>
          <tr><td style="font-size:22px;font-weight:700;padding-bottom:12px">${opts.heading}</td></tr>
          <tr><td style="font-size:15px;line-height:1.6;color:#4b5563;padding-bottom:24px">${opts.intro}</td></tr>
          <tr><td style="padding-bottom:24px">
            <a href="${opts.url}" style="display:inline-block;background:${BRAND};color:#ffffff;text-decoration:none;font-weight:600;padding:12px 24px;border-radius:10px">${opts.button}</a>
          </td></tr>
          <tr><td style="font-size:13px;line-height:1.6;color:#6b7280">
            ${opts.note}<br /><br />
            Nếu nút không hoạt động, hãy mở đường dẫn sau:<br />
            <a href="${opts.url}" style="color:${BRAND};word-break:break-all">${opts.url}</a>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`
}

export function verifyEmailMessage(to: string, name: string, url: string): EmailMessage {
  return {
    to,
    subject: 'Xác thực email tài khoản Memora',
    html: layout({
      heading: `Chào ${escapeHtml(name)},`,
      intro: 'Cảm ơn bạn đã đăng ký Memora. Bấm nút bên dưới để xác thực email và bắt đầu học.',
      button: 'Xác thực email',
      url,
      note: 'Liên kết có hiệu lực trong 24 giờ. Nếu bạn không đăng ký Memora, hãy bỏ qua email này.',
    }),
    text: `Chào ${name},\n\nXác thực email tài khoản Memora tại:\n${url}\n\nLiên kết có hiệu lực trong 24 giờ.`,
  }
}

export function resetPasswordMessage(to: string, name: string, url: string): EmailMessage {
  return {
    to,
    subject: 'Đặt lại mật khẩu Memora',
    html: layout({
      heading: `Chào ${escapeHtml(name)},`,
      intro: 'Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn.',
      button: 'Đặt lại mật khẩu',
      url,
      note: 'Liên kết có hiệu lực trong 1 giờ. Nếu bạn không yêu cầu, hãy bỏ qua email này — mật khẩu của bạn vẫn giữ nguyên.',
    }),
    text: `Chào ${name},\n\nĐặt lại mật khẩu Memora tại:\n${url}\n\nLiên kết có hiệu lực trong 1 giờ. Nếu bạn không yêu cầu, hãy bỏ qua email này.`,
  }
}
