// Cloudflare Access (Managed OAuth) signs in MCP clients and forwards an Access JWT.
// Verifying it here rejects any request that reached the Worker without passing Access.
import {createRemoteJWKSet, jwtVerify} from 'jose'
import type {Env} from './env.ts'

let keys: {teamDomain: string, set: ReturnType<typeof createRemoteJWKSet>} | null = null

// Known OAuth redirect hosts. Anything else is named after its redirect host.
const profileNames: Record<string, string> = {
    'agent.meta.ai': 'muse',
    'muse.ai': 'muse',
}

export type Caller = {
    // Settings are kept per profile. Derived from the OAuth client's redirect URI, which stays fixed
    // while client_id changes every time a client registers itself again.
    profile: string
}

export async function verifyAccess(request: Request, env: Env): Promise<Caller | null> {
    const token = request.headers.get('Cf-Access-Jwt-Assertion')
    if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
        return null
    }
    if (keys?.teamDomain !== env.ACCESS_TEAM_DOMAIN) {
        keys = {teamDomain: env.ACCESS_TEAM_DOMAIN, set: createRemoteJWKSet(new URL(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`))}
    }
    try {
        const {payload} = await jwtVerify(token, keys.set, {issuer: `https://${env.ACCESS_TEAM_DOMAIN}`, audience: env.ACCESS_AUD})
        const oauth = payload.oauth as {client_redirect_uri?: unknown} | undefined
        return {profile: profileOf(oauth?.client_redirect_uri)}
    } catch {
        return null
    }
}

function profileOf(redirectUri: unknown): string {
    if (typeof redirectUri !== 'string') {
        // Signed in with the Access browser cookie instead of OAuth.
        return 'browser'
    }
    let host: string
    try {
        host = new URL(redirectUri).hostname
    } catch {
        return 'unknown'
    }
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') {
        return 'local'
    }
    return profileNames[host] ?? host
}
