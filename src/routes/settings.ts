import { Hono } from 'hono'
import type { AppEnv } from '../env'
import { getPublicSettings } from '../services/settings'

// Cấu hình công khai (F18): giá Premium, thời gian dùng thử, giới hạn, banner thông báo.
// Không cần đăng nhập (landing page dùng). Không có giá trị bí mật.
export const settingsRoutes = new Hono<AppEnv>().get('/public', async (c) =>
  c.json(await getPublicSettings(c.var.db)),
)
