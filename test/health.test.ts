import { exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

describe('GET /v1/health', () => {
  it('returns ok', async () => {
    const res = await exports.default.fetch('http://api.test/v1/health')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 'ok', env: 'test' })
  })

  it('reaches the database', async () => {
    const res = await exports.default.fetch('http://api.test/v1/health/db')
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'ok' })
  })

  it('returns the standard error shape for unknown routes', async () => {
    const res = await exports.default.fetch('http://api.test/v1/nope')
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'Route not found' } })
  })
})
