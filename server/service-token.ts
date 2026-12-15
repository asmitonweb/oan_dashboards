// server/service-token.ts
//
// Access tokens for the registry dashboard services, as this gateway itself.
//
// With their authentication on, the dashboard services accept only tokens the
// IAM (Keycloak) issued to a client holding their role (`charts:read`). The
// gateway gets one per service with the client-credentials grant for its own
// client (DASHBOARD_CLIENT_ID / DASHBOARD_CLIENT_SECRET) at OIDC_TOKEN_URL. No
// user is involved: chart rows are cached across users and refreshed in the
// background, when nobody is signed in.
//
// A token is reused until shortly before it expires, concurrent callers share
// one request, and a rejected token (401) is dropped so the next call fetches
// a new one. Tokens and the secret are never logged.
//
// Switched on by DASHBOARD_API_AUTH=client-credentials; absent or `none`, the
// services are called without credentials.

/** Refresh this long before expiry, so a token never lapses in flight. */
export const EARLY_REFRESH_MS = 30_000

export interface TokenSource {
  token(): Promise<string>
  /** Forget the current token (the API rejected it); the next call fetches anew. */
  invalidate(): void
}

export class ClientCredentialsToken implements TokenSource {
  private current?: { value: string; expiresAt: number }
  private pending?: Promise<string>
  private generation = 0

  constructor(
    private readonly tokenUrl: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly now: () => number = Date.now,
  ) {}

  token(): Promise<string> {
    if (this.current && this.now() < this.current.expiresAt) return Promise.resolve(this.current.value)
    this.pending ??= this.request().finally(() => {
      this.pending = undefined
    })
    return this.pending
  }

  invalidate(): void {
    this.generation++
    this.current = undefined
  }

  private async request(): Promise<string> {
    const generation = this.generation
    // client_secret_basic: id and secret form-encoded, then Base64 (RFC 6749 2.3.1).
    const basic = Buffer.from(`${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`).toString('base64')
    const res = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials' }),
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string
      expires_in?: number
      error?: string
      error_description?: string
    }
    if (!res.ok || !data.access_token) {
      const reason = data.error_description || data.error || ''
      throw new Error(`token endpoint ${this.tokenUrl} answered HTTP ${res.status}${reason ? `: ${reason}` : ''}`)
    }
    const lifetimeMs = Math.max(0, Number(data.expires_in) || 60) * 1000
    // A short-lived token is still reused for half its life.
    const reuseMs = Math.max(lifetimeMs - EARLY_REFRESH_MS, lifetimeMs / 2)
    // Not kept if it was invalidated while this request was in flight.
    if (generation === this.generation) this.current = { value: data.access_token, expiresAt: this.now() + reuseMs }
    return data.access_token
  }
}

export interface ServiceAuthConfig {
  tokenUrl: string
  clientId: string
  clientSecret: string
}

/** The credentials from the environment, or undefined when auth is off. Throws if on but incomplete. */
export function serviceAuthConfig(env: NodeJS.ProcessEnv = process.env): ServiceAuthConfig | undefined {
  const mode = (env.DASHBOARD_API_AUTH || 'none').trim()
  if (mode === 'none') return undefined
  if (mode !== 'client-credentials') {
    throw new Error(`Unknown DASHBOARD_API_AUTH "${mode}" (none or client-credentials)`)
  }
  const tokenUrl = env.OIDC_TOKEN_URL?.trim()
  const clientId = env.DASHBOARD_CLIENT_ID?.trim()
  const clientSecret = env.DASHBOARD_CLIENT_SECRET
  const missing = [
    !tokenUrl && 'OIDC_TOKEN_URL',
    !clientId && 'DASHBOARD_CLIENT_ID',
    !clientSecret && 'DASHBOARD_CLIENT_SECRET',
  ].filter(Boolean)
  if (missing.length > 0) {
    throw new Error(`DASHBOARD_API_AUTH=client-credentials needs ${missing.join(', ')}`)
  }
  return { tokenUrl: tokenUrl!, clientId: clientId!, clientSecret: clientSecret! }
}

const holder = globalThis as typeof globalThis & { __serviceTokens?: Map<string, TokenSource> }

/** The token source for one service (one per service id, kept per process); undefined when auth is off. */
export function serviceTokens(serviceId: string): TokenSource | undefined {
  const config = serviceAuthConfig()
  if (!config) return undefined
  const sources = (holder.__serviceTokens ??= new Map())
  let source = sources.get(serviceId)
  if (!source) {
    source = new ClientCredentialsToken(config.tokenUrl, config.clientId, config.clientSecret)
    sources.set(serviceId, source)
  }
  return source
}
