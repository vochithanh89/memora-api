import type { RequestIdVariables } from 'hono/request-id'
import type { Db } from './db/client'

// `Env` (bindings + vars) được sinh bởi `npm run cf-typegen` từ wrangler.jsonc và .dev.vars
export type AppEnv = {
  Bindings: Env
  Variables: RequestIdVariables & {
    db: Db
    /** Có sau middleware `requireAuth` */
    userId: string
    userRole: 'user' | 'admin'
  }
}
