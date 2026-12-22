import {Client, ProtocolError, StreamableHTTPClientTransport} from '@modelcontextprotocol/client'
import {createMcpHandler, Server} from '@modelcontextprotocol/server'
import * as z from 'zod/v4'
import type {Caller} from './access.ts'
import type {Credentials} from './codex-auth.ts'
import {codexAuth, connectorSettings, egress, type Env} from './env.ts'
import {isUpstreamFailure, parseRetryAfter, UpstreamError} from './upstream-error.ts'

const upstreamUrl = new URL('https://chatgpt.com/backend-api/ps/mcp')
const info = {name: 'codex-mcp-remote', version: '0.2.0'}
// Upstream results are relayed as received; the SDK's strict result schemas reject a few ChatGPT tools.
const anyResult = z.looseObject({})

type Params = Record<string, unknown> & {_meta?: Record<string, unknown>}
type Result = Record<string, any>
type Tool = Result & {name: string}

const listTool = 'connector_settings.list'
const setTool = 'connector_settings.set'
const defaultAccountTool = 'connector_settings.set_default_account'
const settingsTools: Tool[] = [
    {
        name: listTool,
        title: 'List connectors',
        description: 'List the ChatGPT connectors behind this MCP server and whether each is enabled for the calling client. Each client (profile) has its own settings.',
        inputSchema: {type: 'object', properties: {}},
        annotations: {readOnlyHint: true},
    },
    {
        name: setTool,
        title: 'Enable or disable connectors',
        description: 'Enable or disable ChatGPT connectors for the calling client only, for example to hide ones this client already reaches directly. Disabled connectors disappear from tools/list and their tools cannot be called. Clients see the change after they reload the tool list or reconnect.',
        inputSchema: {
            type: 'object',
            properties: {
                connectors: {type: 'array', items: {type: 'string'}, minItems: 1, description: 'Connector IDs or names, as returned by connector_settings.list.'},
                enabled: {type: 'boolean'},
            },
            required: ['connectors', 'enabled'],
        },
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
    },
    {
        name: defaultAccountTool,
        title: 'Set the default account of a connector',
        description: 'Choose which linked account (link_id) a multi-account connector uses when a tool is called without link_id, for the calling client only. Pass link_id null to clear the default; then calls without link_id are refused with the list of accounts. connector_settings.list shows each connector\'s accounts and current default.',
        inputSchema: {
            type: 'object',
            properties: {
                connector: {type: 'string', description: 'Connector ID or name, as returned by connector_settings.list.'},
                link_id: {type: ['string', 'null'], description: 'A link_id listed for that connector, or null to clear.'},
            },
            required: ['connector', 'link_id'],
        },
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
    },
]

// ChatGPT's own features (Sites, Pages, pets, plugin management, ...), not connectors to outside services.
// Hidden from every client: they are neither listed nor callable through this server.
const hiddenNamespaces = new Set([
    'automations',
    'chatgpt_space',
    'codex_document_control',
    'hotline',
    'pets',
    'plugin_management',
    'safety_settings',
    'sites',
    'video_understanding',
    'writing_style',
])

function isHidden(name: string): boolean {
    return hiddenNamespaces.has(name.split('.')[0])
}

const visible = (tool: Tool) => !isHidden(tool.name)

// Tool catalogue cache per isolate, so tools/call can check a tool's connector without listing every time.
let catalogue: {tools: Tool[], at: number} | null = null
const catalogueTtlMs = 10 * 60 * 1000

// Clients speak whichever MCP revision they like to the SDK handler (2026-07-28 or 2025-era).
// ChatGPT advertises 2026-07-28 but omits its required resultType, so the upstream leg stays on initialize.
export function handleMcp(request: Request, env: Env, caller: Caller): Promise<Response> {
    const handler = createMcpHandler(() => bridgeServer(env, caller), {
        onerror: (error) => console.error('mcp handler error', error.message),
    })
    return handler.fetch(request)
}

async function bridgeServer(env: Env, caller: Caller): Promise<Server> {
    const upstream = new Client(info)
    // The upstream leg declares no client capabilities, so server-to-client requests (for example elicitation/create) are refused.
    // Log them so a refusal caused by an unanswered request is visible; the response stays the SDK's usual error.
    upstream.fallbackRequestHandler = async (request) => {
        console.warn('upstream sent an unsupported request', JSON.stringify({method: request.method, params: JSON.stringify(request.params ?? {}).slice(0, logHeadChars)}))
        throw new Error(`Unsupported request from upstream: ${request.method}`)
    }
    // Failing here would answer every request, even server/discover, with a bare HTTP 500 that hides the cause.
    // Keep the failure and report it from the request that needs the upstream.
    const connectFailure = await upstream.connect(new StreamableHTTPClientTransport(upstreamUrl, {fetch: upstreamFetch(env)}), {prior: {kind: 'legacy'}}).then(() => null, (error: unknown) => {
        console.error('upstream connect failed', JSON.stringify({profile: caller.profile, error: errorHead(error)}))
        return {error}
    })
    const relay = async (method: string, params: Params): Promise<any> => {
        if (connectFailure) {
            throw connectFailure.error
        }
        return upstream.request({method, params: withoutEnvelope(params)}, anyResult)
    }
    const settings = connectorSettings(env)

    const allTools = async (): Promise<Tool[]> => {
        const tools: Tool[] = []
        let cursor: string | undefined
        do {
            const page: Result = await relay('tools/list', cursor ? {cursor} : {})
            tools.push(...(page.tools ?? []).filter(visible))
            cursor = page.nextCursor
        } while (cursor)
        catalogue = {tools, at: Date.now()}
        return tools
    }
    const knownTools = async (): Promise<Tool[]> => catalogue && Date.now() - catalogue.at < catalogueTtlMs ? catalogue.tools : allTools()

    const capabilities = upstream.getServerCapabilities() ?? {}
    const server = new Server(info, {
        capabilities: {
            tools: {},
            ...(capabilities.resources ? {resources: {}} : {}),
            ...(capabilities.prompts ? {prompts: {}} : {}),
        },
        instructions: upstream.getInstructions(),
    })
    server.onclose = () => void upstream.close()

    server.setRequestHandler('tools/list', async (request) => {
        const [disabledIds, defaults] = await Promise.all([settings.disabled(caller.profile), settings.defaultLinks(caller.profile)])
        const disabled = new Set(disabledIds)
        const present = (tool: Tool) => withDefaultLink(withValidOutputSchema(tool), defaults)
        if (request.params?.cursor) {
            // A client following upstream pages: filter that page only.
            const page: Result = await relay('tools/list', request.params)
            return {...page, tools: (page.tools ?? []).filter((tool: Tool) => visible(tool) && !disabled.has(connectorOf(tool))).map(present)}
        }
        const tools = (await allTools()).filter((tool) => !disabled.has(connectorOf(tool))).map(present)
        return {tools: [...settingsTools, ...tools]}
    })

    const callTool = async (request: {params: Params & {name: string, arguments?: Record<string, unknown>}}): Promise<any> => {
        const {name} = request.params
        if (name === listTool) {
            return listConnectors(caller.profile, await allTools(), await settings.disabled(caller.profile), await settings.defaultLinks(caller.profile))
        }
        if (name === setTool) {
            return setConnectors(caller.profile, request.params.arguments, await allTools(), settings)
        }
        if (name === defaultAccountTool) {
            return setDefaultAccount(caller.profile, request.params.arguments, await allTools(), settings)
        }
        if (isHidden(name)) {
            return textResult(`${name} is not available through this server.`, true)
        }
        const tool = (await knownTools()).find((candidate) => candidate.name === name) ?? (await allTools()).find((candidate) => candidate.name === name)
        if (tool && (await settings.disabled(caller.profile)).includes(connectorOf(tool))) {
            return textResult(`The ${tool._meta?.connector_name ?? connectorOf(tool)} connector is disabled for this client (profile "${caller.profile}"). Enable it with ${setTool} first.`, true)
        }
        let params = request.params
        const links = tool && (tool.inputSchema?.required ?? []).includes('link_id') ? linksOf(tool) : []
        if (tool && links.length > 0 && !params.arguments?.link_id) {
            // Multi-account tool called without link_id: use this client's default, or refuse with the choices instead of the bare upstream error.
            const linkId = (await settings.defaultLinks(caller.profile))[connectorOf(tool)]
            if (!linkId) {
                return textResult(`${name} needs link_id: choose the account to use and call again with link_id set. Accounts: ${JSON.stringify(links.map(({link_id, link_name, profile_email}) => ({link_id, link_name, profile_email})))}. To skip this next time, set a default with ${defaultAccountTool}.`, true)
            }
            params = {...params, arguments: {...params.arguments, link_id: linkId}}
        }
        const result: Result = await relay('tools/call', params)
        return withValidStructuredContent(result)
    }

    server.setRequestHandler('tools/call', async (request) => {
        const {name} = request.params
        const startedAt = Date.now()
        // One line per call. Keep the start of a refusal so a failed write can be diagnosed; arguments and successful results are not logged.
        const log = (outcome: 'ok' | 'tool_error' | 'rate_limited' | 'failed', error?: string) => {
            const line = JSON.stringify({profile: caller.profile, tool: name, outcome, durationMs: Date.now() - startedAt, error})
            if (outcome === 'ok') {
                console.log('tool call', line)
            } else if (outcome === 'failed') {
                console.error('tool call', line)
            } else {
                console.warn('tool call', line)
            }
        }
        try {
            const result = await callTool(request)
            if (result.isError) {
                log('tool_error', textHead(result))
            } else {
                log('ok')
            }
            return result
        } catch (error) {
            log(error instanceof UpstreamError && error.status === 429 ? 'rate_limited' : 'failed', errorHead(error))
            if (error instanceof ProtocolError) {
                throw error
            }
            // A tool result reaches the agent as is, while clients and portals may replace a protocol error with their own text.
            return textResult(`${name} failed: ${errorHead(error)}`, true)
        }
    })

    if (capabilities.resources) {
        server.setRequestHandler('resources/list', (request) => relay('resources/list', request.params ?? {}))
        server.setRequestHandler('resources/templates/list', (request) => relay('resources/templates/list', request.params ?? {}))
        server.setRequestHandler('resources/read', (request) => relay('resources/read', request.params))
    }
    if (capabilities.prompts) {
        server.setRequestHandler('prompts/list', (request) => relay('prompts/list', request.params ?? {}))
        server.setRequestHandler('prompts/get', (request) => relay('prompts/get', request.params))
    }
    return server
}

type Connector = {id: string, name: string, description: string, tools: number}

function connectors(tools: Tool[]): Connector[] {
    const byId = new Map<string, Connector>()
    for (const tool of tools) {
        const id = connectorOf(tool)
        const entry = byId.get(id) ?? {
            id,
            name: String(tool._meta?.connector_name ?? id),
            description: String(tool._meta?.connector_description ?? '').slice(0, 160),
            tools: 0,
        }
        entry.tools++
        byId.set(id, entry)
    }
    return [...byId.values()].sort((left, right) => left.name.localeCompare(right.name))
}

function listConnectors(profile: string, tools: Tool[], disabled: string[], defaults: Record<string, string>): Result {
    const off = new Set(disabled)
    const list = connectors(tools).map((connector) => {
        const accounts = connectorLinks(tools, connector.id).map(({link_id, link_name, profile_email}) => ({link_id, link_name, profile_email}))
        return {
            ...connector,
            enabled: !off.has(connector.id),
            ...(accounts.length > 0 ? {accounts, default_link_id: defaults[connector.id] ?? null} : {}),
        }
    })
    return {
        content: [{type: 'text', text: JSON.stringify({profile, connectors: list}, null, 2)}],
        structuredContent: {profile, connectors: list},
    }
}

async function setConnectors(profile: string, args: Record<string, unknown> | undefined, tools: Tool[], settings: ReturnType<typeof connectorSettings>): Promise<Result> {
    const requested = Array.isArray(args?.connectors) ? args.connectors.map(String) : []
    if (requested.length === 0 || typeof args?.enabled !== 'boolean') {
        return textResult('Pass connectors (IDs or names) and enabled (true or false).', true)
    }
    const known = connectors(tools)
    const ids: string[] = []
    const unknown: string[] = []
    for (const value of requested) {
        const match = known.find((connector) => connector.id === value || connector.name.toLowerCase() === value.toLowerCase())
        if (match) {
            ids.push(match.id)
        } else {
            unknown.push(value)
        }
    }
    if (unknown.length > 0) {
        return textResult(`Unknown connectors: ${unknown.join(', ')}. Use ${listTool} to see the available IDs and names.`, true)
    }
    const disabled = new Set(await settings.setEnabled(profile, ids, args.enabled))
    const changed = known.filter((connector) => ids.includes(connector.id)).map((connector) => connector.name)
    return textResult(`${args.enabled ? 'Enabled' : 'Disabled'} for profile "${profile}": ${changed.join(', ')}. Disabled now: ${known.filter((connector) => disabled.has(connector.id)).map((connector) => connector.name).join(', ') || 'none'}. Reload the tool list or reconnect to see the change.`)
}

type Link = {link_id: string, link_name?: string, profile_email?: string}

// Multi-account connector tools list their accounts as a JSON array inside the link_id description.
function linksOf(tool: Tool): Link[] {
    const description = tool.inputSchema?.properties?.link_id?.description
    if (typeof description !== 'string') {
        return []
    }
    const start = description.indexOf('[')
    const end = description.lastIndexOf(']')
    if (start < 0 || end <= start) {
        return []
    }
    try {
        const parsed = JSON.parse(description.slice(start, end + 1))
        return Array.isArray(parsed) ? parsed.filter((link): link is Link => typeof link?.link_id === 'string') : []
    } catch {
        return []
    }
}

function connectorLinks(tools: Tool[], connectorId: string): Link[] {
    const byId = new Map<string, Link>()
    for (const tool of tools) {
        if (connectorOf(tool) === connectorId) {
            for (const link of linksOf(tool)) {
                byId.set(link.link_id, link)
            }
        }
    }
    return [...byId.values()]
}

// With a default account set, link_id becomes optional and the description says which account is used.
function withDefaultLink(tool: Tool, defaults: Record<string, string>): Tool {
    const linkId = defaults[connectorOf(tool)]
    const link = linkId ? linksOf(tool).find((candidate) => candidate.link_id === linkId) : undefined
    if (!link) {
        return tool
    }
    const schema = tool.inputSchema
    const linkProperty = schema.properties.link_id
    return {
        ...tool,
        inputSchema: {
            ...schema,
            required: (schema.required ?? []).filter((name: string) => name !== 'link_id'),
            properties: {
                ...schema.properties,
                link_id: {...linkProperty, description: `Optional. If omitted, the default account "${link.link_name ?? link.link_id}" (${link.link_id}) is used. ${linkProperty.description}`},
            },
        },
    }
}

async function setDefaultAccount(profile: string, args: Record<string, unknown> | undefined, tools: Tool[], settings: ReturnType<typeof connectorSettings>): Promise<Result> {
    const requested = typeof args?.connector === 'string' ? args.connector : ''
    const connector = connectors(tools).find((candidate) => candidate.id === requested || candidate.name.toLowerCase() === requested.toLowerCase())
    if (!connector) {
        return textResult(`Unknown connector: ${requested || '(none)'}. Use ${listTool} to see the available IDs and names.`, true)
    }
    const accounts = connectorLinks(tools, connector.id)
    if (accounts.length === 0) {
        return textResult(`${connector.name} has a single account; it needs no default.`, true)
    }
    const linkId = args?.link_id === null ? null : typeof args?.link_id === 'string' ? args.link_id : undefined
    if (linkId === undefined || (linkId !== null && !accounts.some((account) => account.link_id === linkId))) {
        return textResult(`Pass link_id as one of ${JSON.stringify(accounts.map(({link_id, link_name}) => ({link_id, link_name})))}, or null to clear the default.`, true)
    }
    await settings.setDefaultLink(profile, connector.id, linkId)
    const name = linkId ? accounts.find((account) => account.link_id === linkId)?.link_name ?? linkId : null
    return textResult(`${connector.name} for profile "${profile}": ${name ? `calls without link_id now use "${name}" (${linkId})` : 'default cleared; calls without link_id are refused with the list of accounts'}. Reload the tool list or reconnect to see the updated descriptions.`)
}

function connectorOf(tool: Tool): string {
    return String(tool._meta?.connector_id ?? 'unknown')
}

const logHeadChars = 500

function textHead(result: Result): string {
    const text = (Array.isArray(result.content) ? result.content : [])
        .map((block: any) => block?.type === 'text' ? String(block.text) : `[${block?.type ?? 'unknown'}]`)
        .join('\n')
    return text.slice(0, logHeadChars)
}

function errorHead(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).slice(0, logHeadChars)
}

function textResult(text: string, isError = false): Result {
    return {content: [{type: 'text', text}], ...(isError ? {isError: true} : {})}
}

// MCP requires an outputSchema to describe an object; a few ChatGPT tools declare arrays or strings.
function withValidOutputSchema(tool: Tool): Tool {
    if (tool.outputSchema === undefined || tool.outputSchema?.type === 'object') {
        return tool
    }
    const {outputSchema: _, ...rest} = tool
    return rest as Tool
}

// structuredContent must be an object; upstream sends null for text-only results and bare values for the tools above.
function withValidStructuredContent(result: Result): any {
    const value = result.structuredContent
    if (value === undefined || (value !== null && typeof value === 'object' && !Array.isArray(value))) {
        return result
    }
    const {structuredContent: _, ...rest} = result
    return rest
}

// Drop the 2026-07-28 request envelope; the upstream leg is a 2025-era session.
function withoutEnvelope(params: Params): Params {
    const {_meta, ...rest} = params
    const entries = Object.entries(_meta ?? {}).filter(([key]) => !key.startsWith('io.modelcontextprotocol/'))
    return entries.length > 0 ? {...rest, _meta: Object.fromEntries(entries)} : rest
}

// Portals give up on a call after 60 seconds, so waiting out a rate limit has to leave time for the call itself.
const rateLimitWaitMs = 20_000
const rateLimitBackoffMs = [1000, 3000, 6000]
// When ChatGPT said the rate limit ends; shared by the requests of this isolate, which all use the same account.
let rateLimitedUntil = 0

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Created once per client request, so the upstream calls of that request share one waiting budget.
function upstreamFetch(env: Env): typeof fetch {
    const auth = codexAuth(env)
    const deadline = Date.now() + rateLimitWaitMs
    return async (_input, init) => {
        // The transport only ever targets upstreamUrl; the VPC egress relays that one endpoint.
        const send = (credentials: Credentials) => env.EGRESS.fetch(egress.chatgpt, {...init, headers: upstreamHeaders(init?.headers, credentials)})
        for (let attempt = 0; ; attempt++) {
            const limitedMs = rateLimitedUntil - Date.now()
            if (init?.method === 'POST' && limitedMs > 0) {
                if (rateLimitedUntil > deadline) {
                    throw new UpstreamError(429, Math.ceil(limitedMs / 1000))
                }
                await sleep(limitedMs)
                init.signal?.throwIfAborted()
            }
            let response = await send(await auth.credentials())
            // Never replay tool calls: they may already have changed remote data.
            if (response.status === 401 && !String(init?.body ?? '').includes('"tools/call"')) {
                response = await send(await auth.credentials(true))
            }
            // Only POST carries requests; the SDK handles a refused GET stream itself.
            if (init?.method !== 'POST' || !isUpstreamFailure(response.status)) {
                return response
            }
            const {status} = response
            const retryAfter = parseRetryAfter(response.headers.get('Retry-After'))
            console.warn('upstream http failure', JSON.stringify({status, retryAfter, attempt, body: (await response.text().catch(() => '')).slice(0, logHeadChars)}))
            if (status === 429) {
                if (retryAfter !== null) {
                    rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + retryAfter * 1000)
                }
                // A 429 is refused before the tool runs, so unlike other failures it is safe to send again.
                const waitMs = Math.max(rateLimitBackoffMs[attempt] ?? Infinity, (retryAfter ?? 0) * 1000)
                if (Date.now() + waitMs <= deadline) {
                    console.warn('rate limit wait', JSON.stringify({waitMs, attempt}))
                    await sleep(waitMs)
                    init.signal?.throwIfAborted()
                    continue
                }
            }
            throw new UpstreamError(status, retryAfter)
        }
    }
}

function upstreamHeaders(source: HeadersInit | undefined, credentials: Credentials): Headers {
    const headers = new Headers(source)
    headers.set('Authorization', `Bearer ${credentials.accessToken}`)
    headers.set('ChatGPT-Account-ID', credentials.accountId)
    headers.set('X-OpenAI-Product-Sku', 'codex')
    return headers
}
