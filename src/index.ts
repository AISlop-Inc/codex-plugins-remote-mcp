import {verifyAccess} from './access.ts'
import {handleMcp} from './bridge.ts'
import {bearer, codexAuth, connectorSettings, sameSecret, type Env} from './env.ts'

export {CodexAuth} from './codex-auth.ts'
export {ConnectorSettings} from './settings.ts'

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const {pathname} = new URL(request.url)
        if (pathname === '/mcp') {
            // Sign-in (OAuth through the Access identity provider) and policy checks happen in Cloudflare Access.
            const caller = await verifyAccess(request, env)
            // Set by MCP 2026-07-28 clients and by the portal; both are only labels chosen by the client.
            const rpc = {rpcMethod: request.headers.get('Mcp-Method'), client: request.headers.get('X-Forwarded-User-Agent')}
            if (!caller) {
                console.warn('mcp request refused', JSON.stringify({method: request.method, ...rpc}))
                return new Response('Forbidden: sign in through Cloudflare Access.\n', {status: 403})
            }
            console.log('mcp request', JSON.stringify({profile: caller.profile, method: request.method, ...rpc}))
            return handleMcp(request, env, caller)
        }
        if (pathname.startsWith('/admin/')) {
            return admin(request, env, pathname)
        }
        if (pathname === '/') {
            return new Response('Codex MCP remote. Connect an MCP client to /mcp.\n')
        }
        return new Response('Not found.\n', {status: 404})
    },

    // Daily (wrangler.jsonc triggers.crons): renew the Codex session before it expires, even when nobody calls /mcp.
    async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
        try {
            const status = await codexAuth(env).refreshIfExpiringWithin(refreshAheadMs)
            console.log('codex auth check', JSON.stringify(status))
        } catch (error) {
            console.error('codex auth refresh failed', error instanceof Error ? error.message : String(error))
            throw error
        }
    },
} satisfies ExportedHandler<Env>

const refreshAheadMs = 3 * 24 * 60 * 60 * 1000

async function admin(request: Request, env: Env, pathname: string): Promise<Response> {
    if (!await sameSecret(bearer(request), env.ADMIN_TOKEN)) {
        return new Response('Unauthorized.\n', {status: 401, headers: {'WWW-Authenticate': 'Bearer'}})
    }
    const auth = codexAuth(env)
    if (pathname === '/admin/credentials' && request.method === 'PUT') {
        try {
            return Response.json(await auth.replace(await request.json()))
        } catch (error) {
            return Response.json({error: error instanceof Error ? error.message : 'Invalid credentials.'}, {status: 400})
        }
    }
    if (pathname === '/admin/status' && request.method === 'GET') {
        return Response.json(await auth.status())
    }
    if (pathname === '/admin/connectors' && request.method === 'GET') {
        return Response.json(await connectorSettings(env).profiles())
    }
    if (pathname === '/admin/refresh' && request.method === 'POST') {
        try {
            await auth.credentials(true)
            return Response.json(await auth.status())
        } catch (error) {
            return Response.json({error: error instanceof Error ? error.message : 'Refresh failed.'}, {status: 502})
        }
    }
    return new Response('Not found.\n', {status: 404})
}
