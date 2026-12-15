import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ClientCredentialsToken, serviceAuthConfig } from './service-token'
import { fetchChart, type DashboardService } from './dashboard-services'

const realFetch = globalThis.fetch
let calls: { url: string; init?: RequestInit }[]
let handler: (url: string, init?: RequestInit) => Response | Promise<Response>

beforeEach(() => {
  calls = []
  handler = () => new Response('{}')
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return handler(url, init)
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.DASHBOARD_API_AUTH
  delete process.env.OIDC_TOKEN_URL
  delete process.env.DASHBOARD_CLIENT_ID
  delete process.env.DASHBOARD_CLIENT_SECRET
  delete (globalThis as { __serviceTokens?: unknown }).__serviceTokens
})

const tokenResponse = (token: string, expiresIn = 300) => Response.json({ access_token: token, expires_in: expiresIn })

describe('ClientCredentialsToken', () => {
  test('requests with client_secret_basic and caches until shortly before expiry', async () => {
    let now = 1_000_000
    let n = 0
    handler = () => tokenResponse(`t${++n}`, 300)
    const source = new ClientCredentialsToken('http://iam/token', 'gw', 's e/cret', () => now)

    expect(await source.token()).toBe('t1')
    expect(await source.token()).toBe('t1')
    expect(calls).toHaveLength(1)
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('gw:s%20e%2Fcret').toString('base64')}`)
    expect(String(calls[0].init?.body)).toBe('grant_type=client_credentials')

    now += 269_000 // 300 s lifetime, refreshed 30 s early: still cached at 269 s
    expect(await source.token()).toBe('t1')
    now += 2_000
    expect(await source.token()).toBe('t2')
    expect(calls).toHaveLength(2)
  })

  test('concurrent callers share one request', async () => {
    handler = async () => {
      await new Promise(r => setTimeout(r, 10))
      return tokenResponse('shared')
    }
    const source = new ClientCredentialsToken('http://iam/token', 'gw', 'x')
    const tokens = await Promise.all([source.token(), source.token(), source.token()])
    expect(tokens).toEqual(['shared', 'shared', 'shared'])
    expect(calls).toHaveLength(1)
  })

  test('invalidate forces a new token; a failed request is not cached', async () => {
    let n = 0
    handler = () => (n++ === 0 ? Response.json({ error: 'unauthorized_client' }, { status: 401 }) : tokenResponse(`t${n}`))
    const source = new ClientCredentialsToken('http://iam/token', 'gw', 'x')
    await expect(source.token()).rejects.toThrow(/HTTP 401: unauthorized_client/)
    expect(await source.token()).toBe('t2')
    source.invalidate()
    expect(await source.token()).toBe('t3')
  })

  test('error messages never contain the secret or a token', async () => {
    handler = () => Response.json({ error: 'invalid_client' }, { status: 401 })
    const source = new ClientCredentialsToken('http://iam/token', 'gw', 'topsecret')
    const error = await source.token().catch(e => e as Error)
    expect(String(error.message)).not.toContain('topsecret')
  })
})

describe('serviceAuthConfig', () => {
  test('is off by default and for none', () => {
    expect(serviceAuthConfig({})).toBeUndefined()
    expect(serviceAuthConfig({ DASHBOARD_API_AUTH: 'none' })).toBeUndefined()
  })
  test('client-credentials needs all three variables', () => {
    expect(() => serviceAuthConfig({ DASHBOARD_API_AUTH: 'client-credentials' })).toThrow(/OIDC_TOKEN_URL, DASHBOARD_CLIENT_ID, DASHBOARD_CLIENT_SECRET/)
    expect(
      serviceAuthConfig({ DASHBOARD_API_AUTH: 'client-credentials', OIDC_TOKEN_URL: 'u', DASHBOARD_CLIENT_ID: 'i', DASHBOARD_CLIENT_SECRET: 's' }),
    ).toEqual({ tokenUrl: 'u', clientId: 'i', clientSecret: 's' })
  })
  test('rejects an unknown mode', () => {
    expect(() => serviceAuthConfig({ DASHBOARD_API_AUTH: 'basic' })).toThrow(/Unknown DASHBOARD_API_AUTH/)
  })
})

describe('fetchChart', () => {
  const service: DashboardService = { id: 'farmer-registry', urlEnv: 'X', filters: [], charts: [] }

  test('without auth configured, sends no Authorization header (current behaviour)', async () => {
    const res = await fetchChart(service, 'http://api/api/v1/charts/a')
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBeUndefined()
  })

  test('sends a bearer token and retries once on 401 with a fresh token', async () => {
    process.env.DASHBOARD_API_AUTH = 'client-credentials'
    process.env.OIDC_TOKEN_URL = 'http://iam/token'
    process.env.DASHBOARD_CLIENT_ID = 'gw'
    process.env.DASHBOARD_CLIENT_SECRET = 'x'
    let issued = 0
    handler = (url, init) => {
      if (url === 'http://iam/token') return tokenResponse(`tok${++issued}`)
      const auth = (init?.headers as Record<string, string>).Authorization
      return auth === 'Bearer tok2' ? Response.json([{ ok: 1 }]) : new Response('no', { status: 401 })
    }
    const res = await fetchChart(service, 'http://api/api/v1/charts/a')
    expect(res.status).toBe(200)
    expect(issued).toBe(2)
    expect(calls.filter(c => c.url !== 'http://iam/token')).toHaveLength(2)
    // Token reused for the next call, and kept per service.
    await fetchChart(service, 'http://api/api/v1/charts/b')
    expect(issued).toBe(2)
  })

  test('a persistent 401 is returned after one retry, not looped', async () => {
    process.env.DASHBOARD_API_AUTH = 'client-credentials'
    process.env.OIDC_TOKEN_URL = 'http://iam/token'
    process.env.DASHBOARD_CLIENT_ID = 'gw'
    process.env.DASHBOARD_CLIENT_SECRET = 'x'
    handler = url => (url === 'http://iam/token' ? tokenResponse('t') : new Response('no', { status: 401 }))
    const res = await fetchChart(service, 'http://api/api/v1/charts/a')
    expect(res.status).toBe(401)
    expect(calls.filter(c => c.url !== 'http://iam/token')).toHaveLength(2)
  })
})
