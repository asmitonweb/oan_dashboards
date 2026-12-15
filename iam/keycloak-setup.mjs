// Keycloak side of the gateway's service authentication, through the Keycloak
// admin REST API. Idempotent; run on every deploy (helm post-install/upgrade job):
//   - the confidential client DASHBOARD_CLIENT_ID with a service account and no
//     login flows (no user ever signs in as the gateway), its secret set to
//     DASHBOARD_CLIENT_SECRET;
//   - for each client in DASHBOARD_API_CLIENT_IDS (space separated, e.g.
//     farmer-registry-dashboard-api): that client (when missing; it only holds
//     a role), its role DASHBOARD_API_ROLE, and that role for the gateway's
//     service account. The gateway's client-credentials tokens then name each
//     dashboard-api in `aud` and carry the role, which is what the dashboard-api
//     checks (its AUTH_AUDIENCE and AUTH_ROLE).
//
// Environment:
//   KEYCLOAK_URL, KEYCLOAK_REALM              the realm the dashboard-apis trust
//   KEYCLOAK_ADMIN, KEYCLOAK_ADMIN_PASSWORD   master-realm admin
//   DASHBOARD_CLIENT_ID, DASHBOARD_CLIENT_SECRET
//   DASHBOARD_API_CLIENT_IDS, DASHBOARD_API_ROLE (default charts:read)
//   MAX_ATTEMPTS  retries per step, 5 s apart (default 40)
// Secrets are never printed.
const env = (name, fallback) => {
  const value = process.env[name]?.trim()
  if (value) return value
  if (fallback !== undefined) return fallback
  throw new Error(`${name} is not set`)
}
const baseUrl = env("KEYCLOAK_URL").replace(/\/+$/, "")
const realm = env("KEYCLOAK_REALM")
const clientId = env("DASHBOARD_CLIENT_ID")
const clientSecret = env("DASHBOARD_CLIENT_SECRET")
const apiClientIds = env("DASHBOARD_API_CLIENT_IDS").split(/\s+/).filter(Boolean)
const apiRole = env("DASHBOARD_API_ROLE", "charts:read")
const maxAttempts = Number(process.env.MAX_ATTEMPTS) || 40
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function retry(step, fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= maxAttempts) throw new Error(`${step} failed: ${error.message}`)
      console.log(`  ${step} not ready (attempt ${attempt}): ${error.message}`)
      await sleep(5000)
    }
  }
}

const token = await retry("admin login", async () => {
  const res = await fetch(`${baseUrl}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: env("KEYCLOAK_ADMIN", "admin"),
      password: env("KEYCLOAK_ADMIN_PASSWORD"),
    }),
    signal: AbortSignal.timeout(10000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.access_token) throw new Error(`HTTP ${res.status} ${data.error_description || data.error || ""}`.trim())
  return data.access_token
})

const admin = `${baseUrl}/admin/realms/${encodeURIComponent(realm)}`
async function api(method, path, body) {
  const res = await fetch(`${admin}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  if (res.status === 404 && method === "GET") return null
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res.status === 204 || res.status === 201 ? null : res.json()
}

const findClient = async id => (await api("GET", `/clients?clientId=${encodeURIComponent(id)}`))?.[0]

async function ensureRole(clientUuid, name, description) {
  const path = `/clients/${clientUuid}/roles/${encodeURIComponent(name)}`
  const existing = await api("GET", path)
  if (existing) return existing
  await api("POST", `/clients/${clientUuid}/roles`, { name, description })
  console.log(`Created role '${name}'`)
  return api("GET", path)
}

/** Add one client role to a user; existing mappings are never removed. */
async function grantRole(userId, targetClientUuid, role) {
  const path = `/users/${encodeURIComponent(userId)}/role-mappings/clients/${encodeURIComponent(targetClientUuid)}`
  const before = await api("GET", path)
  if (!Array.isArray(before) || !role?.id) throw new Error("Cannot verify existing client role mappings")
  if (!before.some(existing => existing.id === role.id)) await api("POST", path, [role])
  const after = await api("GET", path)
  if (!Array.isArray(after) || ![...before, role].every(expected => after.some(actual => actual.id === expected.id))) {
    throw new Error("Client role grant verification failed or an existing role was removed")
  }
}

let client = await findClient(clientId)
if (!client) {
  await api("POST", "/clients", {
    clientId,
    enabled: true,
    publicClient: false,
    secret: clientSecret,
    serviceAccountsEnabled: true,
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    description: "OAN dashboards gateway: reads the registry dashboard-apis",
  })
  client = await findClient(clientId)
  console.log(`Created client ${clientId}`)
} else {
  // Keep the secret in step with the release's Secret.
  await api("PUT", `/clients/${client.id}`, { ...client, secret: clientSecret, serviceAccountsEnabled: true })
}

const serviceAccount = await api("GET", `/clients/${client.id}/service-account-user`)
for (const apiClientId of apiClientIds) {
  let apiClient = await findClient(apiClientId)
  if (!apiClient) {
    await api("POST", "/clients", {
      clientId: apiClientId,
      enabled: true,
      publicClient: false,
      serviceAccountsEnabled: false,
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      description: "Registry dashboard-api: holds the role its callers need",
    })
    apiClient = await findClient(apiClientId)
    console.log(`Created client ${apiClientId}`)
  }
  const roleRep = await ensureRole(apiClient.id, apiRole, "May read the registry dashboard-api (aggregate chart rows)")
  await grantRole(serviceAccount.id, apiClient.id, roleRep)
  console.log(`Granted '${apiRole}' on ${apiClientId} to ${clientId}'s service account`)
}
console.log(`[${realm}] ${clientId}: ready for ${apiClientIds.length} dashboard-api(s)`)
