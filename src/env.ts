import type { RequestIdVariables } from 'hono/request-id'
import type { Db } from './db/client'

export type WorkerEnv = Env & {
  WEB_APP_URL?: string
  MOBILE_APP_URL?: string
  MOBILE_PASSWORD_RESET_URL?: string
  MOBILE_BILLING_RETURN_URL?: string
}

// `Env` (bindings + vars) được sinh bởi `npm run cf-typegen` từ wrangler.jsonc và .dev.vars
export type AppEnv = {
  Bindings: WorkerEnv
  Variables: RequestIdVariables & {
    db: Db
    /** Có sau middleware `requireAuth` */
    userId: string
    userRole: 'user' | 'admin'
  }
}
