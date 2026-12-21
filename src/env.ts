import type {CodexAuth} from './codex-auth.ts'
import type {ConnectorSettings} from './settings.ts'

export interface Env {
    CODEX_AUTH: DurableObjectNamespace<CodexAuth>
    CONNECTOR_SETTINGS: DurableObjectNamespace<ConnectorSettings>
    // Workers VPC service to codex-egress in the nanasiapps cluster (infra k8s/infra/codex-egress.yaml).
    EGRESS: Fetcher
    // Cloudflare Access team domain and the AUD tag of the "codex-mcp" Access application (not secrets).
    ACCESS_TEAM_DOMAIN: string
    ACCESS_AUD: string
    // Bearer token for /admin/* (uploading Codex credentials).
    ADMIN_TOKEN: string
}

// chatgpt.com rejects requests from Cloudflare Workers, so both upstream calls leave through the cluster.
export const egress = {
    chatgpt: 'http://codex-egress.internal/chatgpt/backend-api/ps/mcp',
    openaiToken: 'http://codex-egress.internal/openai-auth/oauth/token',
}

export function codexAuth(env: Env) {
    return env.CODEX_AUTH.get(env.CODEX_AUTH.idFromName('owner'))
}

export function connectorSettings(env: Env) {
    return env.CONNECTOR_SETTINGS.get(env.CONNECTOR_SETTINGS.idFromName('owner'))
}

export async function sameSecret(given: string | null | undefined, expected: string | undefined): Promise<boolean> {
    if (!given || !expected) {
        return false
    }
    const encoder = new TextEncoder()
    const [left, right] = await Promise.all([given, expected].map((value) => crypto.subtle.digest('SHA-256', encoder.encode(value))))
    return crypto.subtle.timingSafeEqual(left, right)
}

export function bearer(request: Request): string | null {
    return /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1] ?? null
}
