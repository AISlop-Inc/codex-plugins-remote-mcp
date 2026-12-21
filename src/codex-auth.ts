import {DurableObject} from 'cloudflare:workers'
import {egress, type Env} from './env.ts'

// Values from openai/codex codex-rs/login/src/auth/manager.rs (endpoint https://auth.openai.com/oauth/token, via egress).
const clientId = 'app_EMoamEEZ73f0CkXaXp7hrann'
const refreshWindowMs = 5 * 60 * 1000
const refreshIntervalMs = 8 * 24 * 60 * 60 * 1000

type StoredAuth = {
    accessToken: string
    refreshToken: string | null
    idToken: string | null
    accountId: string
    lastRefresh: number
}

export type Credentials = {accessToken: string, accountId: string}

export type AuthStatus = {
    configured: boolean
    refreshable: boolean
    accessTokenExpiresAt: string | null
    lastRefresh: string | null
}

// A single instance owns the refresh token, so rotations never race each other.
export class CodexAuth extends DurableObject<Env> {
    private refreshing: Promise<StoredAuth> | null = null

    async replace(snapshot: unknown): Promise<AuthStatus> {
        const auth = parseSnapshot(snapshot)
        if (!auth) {
            throw new Error('Expected a Codex auth.json with tokens.access_token and tokens.account_id.')
        }
        await this.ctx.storage.put('auth', auth)
        return describe(auth)
    }

    async status(): Promise<AuthStatus> {
        const auth = await this.ctx.storage.get<StoredAuth>('auth')
        return auth ? describe(auth) : {configured: false, refreshable: false, accessTokenExpiresAt: null, lastRefresh: null}
    }

    async credentials(force = false): Promise<Credentials> {
        let auth = await this.ctx.storage.get<StoredAuth>('auth')
        if (!auth) {
            throw new Error('Codex credentials are not uploaded yet. Run scripts/login.sh.')
        }
        if (force || isStale(auth)) {
            auth = await this.refresh(auth)
        }
        return {accessToken: auth.accessToken, accountId: auth.accountId}
    }

    // Called by the daily cron: refresh ahead of time so the session survives days without any MCP traffic.
    async refreshIfExpiringWithin(windowMs: number): Promise<AuthStatus & {refreshed: boolean}> {
        const auth = await this.ctx.storage.get<StoredAuth>('auth')
        if (!auth) {
            return {...await this.status(), refreshed: false}
        }
        const expiry = expiresAt(auth.accessToken)
        const due = Number.isFinite(expiry) ? expiry - windowMs <= Date.now() : auth.lastRefresh + refreshIntervalMs - windowMs <= Date.now()
        if (!due) {
            return {...describe(auth), refreshed: false}
        }
        return {...describe(await this.refresh(auth)), refreshed: true}
    }

    private refresh(auth: StoredAuth): Promise<StoredAuth> {
        this.refreshing ??= this.requestRefresh(auth).finally(() => {
            this.refreshing = null
        })
        return this.refreshing
    }

    private async requestRefresh(auth: StoredAuth): Promise<StoredAuth> {
        if (!auth.refreshToken) {
            if (expiresAt(auth.accessToken) > Date.now()) {
                return auth
            }
            throw new Error('Codex access token expired and no refresh token was uploaded. Run scripts/login.sh.')
        }
        const response = await this.env.EGRESS.fetch(egress.openaiToken, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({grant_type: 'refresh_token', client_id: clientId, refresh_token: auth.refreshToken}),
        })
        if (!response.ok) {
            // The IdP may echo credential material, so only the status and error code are surfaced.
            const code = await response.json().then((body: any) => body?.error?.code ?? body?.error, () => null)
            throw new Error(`Codex token refresh failed (HTTP ${response.status}${typeof code === 'string' ? `, ${code}` : ''}). Run scripts/login.sh.`)
        }
        const body = await response.json<{access_token?: string, refresh_token?: string, id_token?: string}>()
        if (!body.access_token) {
            throw new Error('Codex token refresh returned no access token.')
        }
        const next: StoredAuth = {
            accessToken: body.access_token,
            refreshToken: body.refresh_token ?? auth.refreshToken,
            idToken: body.id_token ?? auth.idToken,
            accountId: auth.accountId,
            lastRefresh: Date.now(),
        }
        await this.ctx.storage.put('auth', next)
        return next
    }
}

function parseSnapshot(snapshot: unknown): StoredAuth | null {
    const root = snapshot as {tokens?: Record<string, unknown>, last_refresh?: unknown} | null
    const tokens = root?.tokens
    const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : null
    const accessToken = text(tokens?.access_token)
    const accountId = text(tokens?.account_id)
    if (!accessToken || !accountId) {
        return null
    }
    const lastRefresh = Date.parse(String(root?.last_refresh ?? ''))
    return {
        accessToken,
        refreshToken: text(tokens?.refresh_token),
        idToken: text(tokens?.id_token),
        accountId,
        lastRefresh: Number.isFinite(lastRefresh) ? lastRefresh : Date.now(),
    }
}

function isStale(auth: StoredAuth): boolean {
    const expiry = expiresAt(auth.accessToken)
    if (Number.isFinite(expiry)) {
        return expiry - refreshWindowMs <= Date.now()
    }
    return auth.lastRefresh + refreshIntervalMs < Date.now()
}

function expiresAt(token: string): number {
    try {
        const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
        const exp = JSON.parse(atob(payload)).exp
        return typeof exp === 'number' ? exp * 1000 : Number.NaN
    } catch {
        return Number.NaN
    }
}

function describe(auth: StoredAuth): AuthStatus {
    const expiry = expiresAt(auth.accessToken)
    return {
        configured: true,
        refreshable: auth.refreshToken !== null,
        accessTokenExpiresAt: Number.isFinite(expiry) ? new Date(expiry).toISOString() : null,
        lastRefresh: new Date(auth.lastRefresh).toISOString(),
    }
}
