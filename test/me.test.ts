import { describe, expect, it } from 'vitest'
import { PASSWORD, registerClient, TestClient } from './helpers'

describe('PATCH /v1/me', () => {
  it('updates profile fields', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/me', {
      method: 'PATCH',
      json: { name: 'New Name', timezone: 'Asia/Tokyo', level: 'B2', dailyNewLimit: 30 },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      user: { name: 'New Name', timezone: 'Asia/Tokyo', level: 'B2', dailyNewLimit: 30 },
    })

    const me = (await (await client.request('/v1/me')).json()) as { user: { level: string } }
    expect(me.user.level).toBe('B2')
  })

  it('allows clearing the level', async () => {
    const { client } = await registerClient()
    await client.request('/v1/me', { method: 'PATCH', json: { level: 'A1' } })
    const res = await client.request('/v1/me', { method: 'PATCH', json: { level: null } })
    expect(await res.json()).toMatchObject({ user: { level: null } })
  })

  it('rejects invalid values and empty patches', async () => {
    const { client } = await registerClient()
    const invalid = await client.request('/v1/me', {
      method: 'PATCH',
      json: { timezone: 'Mars/Base', dailyNewLimit: 0, level: 'Z9' },
    })
    expect(invalid.status).toBe(400)
    const body = (await invalid.json()) as { error: { fields: Record<string, string> } }
    expect(Object.keys(body.error.fields).sort()).toEqual(['dailyNewLimit', 'level', 'timezone'])

    const empty = await client.request('/v1/me', { method: 'PATCH', json: {} })
    expect(empty.status).toBe(400)
  })

  it('requires authentication', async () => {
    const res = await new TestClient().request('/v1/me', { method: 'PATCH', json: { name: 'X' } })
    expect(res.status).toBe(401)
  })
})

describe('POST /v1/me/password', () => {
  it('changes the password, keeps this session and signs out other sessions', async () => {
    const { client, email } = await registerClient()
    const otherDevice = new TestClient()
    await otherDevice.request('/v1/auth/login', { json: { email, password: PASSWORD } })

    const res = await client.request('/v1/me/password', {
      json: { currentPassword: PASSWORD, newPassword: 'a-brand-new-password' },
    })
    expect(res.status).toBe(204)

    expect((await client.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(204)
    expect((await otherDevice.request('/v1/auth/refresh', { method: 'POST' })).status).toBe(401)

    const oldLogin = await new TestClient().request('/v1/auth/login', {
      json: { email, password: PASSWORD },
    })
    expect(oldLogin.status).toBe(401)
    const newLogin = await new TestClient().request('/v1/auth/login', {
      json: { email, password: 'a-brand-new-password' },
    })
    expect(newLogin.status).toBe(200)
  })

  it('rejects a wrong current password with 400 (not 401)', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/me/password', {
      json: { currentPassword: 'wrong-password', newPassword: 'a-brand-new-password' },
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_current_password' } })
  })

  it('enforces the new password rules', async () => {
    const { client } = await registerClient()
    const res = await client.request('/v1/me/password', {
      json: { currentPassword: PASSWORD, newPassword: 'short' },
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      error: { fields: { newPassword: expect.any(String) } },
    })
  })
})
