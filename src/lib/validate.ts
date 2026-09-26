import { zValidator } from '@hono/zod-validator'
import type { ValidationTargets } from 'hono'
import type { ZodType } from 'zod'

/**
 * `zValidator` trả lỗi theo format chung của API:
 * `{ error: { code: 'validation_error', message, fields: { <field>: <message> } } }`.
 */
export const validate = <Target extends keyof ValidationTargets, Schema extends ZodType>(
  target: Target,
  schema: Schema,
) =>
  zValidator(target, schema, (result, c) => {
    if (result.success) return
    const fields: Record<string, string> = {}
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_'
      fields[key] ??= issue.message
    }
    return c.json({ error: { code: 'validation_error', message: 'Invalid input', fields } }, 400)
  })
