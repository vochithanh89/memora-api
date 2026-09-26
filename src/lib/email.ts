export type EmailMessage = {
  to: string
  subject: string
  html: string
  text: string
}

const RESEND_ENDPOINT = 'https://api.resend.com/emails'

/**
 * Gửi email qua Resend (https://resend.com/docs/api-reference/emails/send-email).
 * Dev local luôn in email ra log để lấy link — kể cả khi có key, vì sender test của Resend
 * chỉ gửi được tới email chủ tài khoản. Không có `RESEND_API_KEY` thì chỉ in, không gửi.
 */
export async function sendEmail(env: Env, message: EmailMessage): Promise<void> {
  if (env.APP_ENV === 'development' || !env.RESEND_API_KEY) {
    console.log(`[email] to=${message.to} subject="${message.subject}"\n${message.text}`)
  }
  if (!env.RESEND_API_KEY) return

  const res = await fetch(RESEND_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [message.to],
      subject: message.subject,
      html: message.html,
      text: message.text,
    }),
  })
  if (!res.ok) throw new Error(`Resend responded ${res.status}: ${await res.text()}`)
}
