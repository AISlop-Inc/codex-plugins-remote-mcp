import assert from 'node:assert/strict'
import {test} from 'node:test'
import type {Env} from '../src/env.ts'

type Bridge = typeof import('../src/bridge.ts')

// The bridge remembers a rate limit per isolate; a fresh module per environment keeps tests independent.
let copies = 0
const bridges = new WeakMap<Env, Promise<Bridge>>()
const freshBridge = (): Promise<Bridge> => import(`../src/bridge.ts?copy=${++copies}`)

type Rpc = {id?: number, method: string}
type Reply = (rpc: Rpc) => Response | null

const toolName = 'slack.slack_read_thread'

const rpcResult = (rpc: Rpc, result: unknown) => Response.json({jsonrpc: '2.0', id: rpc.id, result})

// A minimal ChatGPT MCP server; `reply` overrides single requests to make them fail.
function fakeEnv(reply: Reply): {env: Env, methods: string[]} {
    const methods: string[] = []
    const egressFetch = async (_url: string, init: RequestInit): Promise<Response> => {
        if (init.method !== 'POST') {
            return new Response(null, {status: 405})
        }
        const rpc = JSON.parse(String(init.body)) as Rpc
        methods.push(rpc.method)
        const override = reply(rpc)
        if (override) {
            return override
        }
        if (rpc.method === 'initialize') {
            return rpcResult(rpc, {protocolVersion: '2025-11-25', capabilities: {tools: {}}, serverInfo: {name: 'fake', version: '1'}})
        }
        if (rpc.method === 'tools/list') {
            return rpcResult(rpc, {tools: [{name: toolName, inputSchema: {type: 'object'}, _meta: {connector_id: 'slack'}}]})
        }
        if (rpc.method === 'tools/call') {
            return rpcResult(rpc, {content: [{type: 'text', text: 'thread'}]})
        }
        return new Response(null, {status: 202})
    }
    const stub = (value: unknown) => ({idFromName: () => 'owner', get: () => value})
    const env = {
        EGRESS: {fetch: egressFetch},
        CODEX_AUTH: stub({credentials: async () => ({accessToken: 'token', accountId: 'account'})}),
        CONNECTOR_SETTINGS: stub({disabled: async () => [], defaultLinks: async () => ({})}),
    } as unknown as Env
    bridges.set(env, freshBridge())
    return {env, methods}
}

async function send(env: Env, method: string, params: Record<string, unknown> = {}): Promise<{status: number, body: any}> {
    const request = new Request('https://codex-mcp.test/mcp', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25'},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    })
    const {handleMcp} = await bridges.get(env)!
    const response = await handleMcp(request, env, {profile: 'test'})
    const text = await response.text()
    const data = text.split('\n').find((line) => line.startsWith('data: {'))
    return {status: response.status, body: JSON.parse(data ? data.slice('data: '.length) : text)}
}

const callTool = (env: Env) => send(env, 'tools/call', {name: toolName, arguments: {}})
const failing = (method: string, status: number, headers: Record<string, string> = {}): Reply =>
    (rpc) => rpc.method === method ? new Response('<html>blocked</html>', {status, headers}) : null

function errorText(body: any): string {
    assert.equal(body.result?.isError, true, JSON.stringify(body))
    return body.result.content[0].text
}

test('a normal call is relayed', async () => {
    const {body} = await callTool(fakeEnv(() => null).env)
    assert.equal(body.result.content[0].text, 'thread')
})

for (const method of ['initialize', 'tools/call']) {
    test(`HTTP 429 on ${method} is reported as a rate limit with the wait time`, async () => {
        const {env, methods} = fakeEnv(failing(method, 429, {'Retry-After': '30'}))
        const text = errorText((await callTool(env)).body)
        assert.match(text, /rate limit/i)
        assert.match(text, /HTTP 429/)
        assert.match(text, /30 seconds/)
        assert.doesNotMatch(text, /<html>/)
        const sent = methods.length
        assert.match(errorText((await callTool(env)).body), /Retry after (30|29) seconds/)
        assert.deepEqual(methods.slice(sent), [], 'nothing is sent before the limit ends')
    })
}

test('a 429 without Retry-After does not invent a wait time', async () => {
    const text = errorText((await callTool(fakeEnv(failing('tools/call', 429)).env)).body)
    assert.match(text, /rate limit/i)
    assert.doesNotMatch(text, /\d+ seconds/)
})

test('other upstream failures are not called rate limits', async () => {
    for (const status of [401, 403, 504]) {
        const text = errorText((await callTool(fakeEnv(failing('tools/call', status)).env)).body)
        assert.match(text, new RegExp(`HTTP ${status}`))
        assert.doesNotMatch(text, /rate limit/i)
    }
})

test('a client can still connect while the upstream is rate limited', async () => {
    const {status, body} = await send(fakeEnv(failing('initialize', 429)).env, 'initialize', {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: {name: 'test', version: '1'},
    })
    assert.equal(status, 200)
    assert.ok(body.result.capabilities.tools)
})

test('a failed tools/list is an error, not an empty list', async () => {
    const {body} = await send(fakeEnv(failing('initialize', 429)).env, 'tools/list')
    assert.equal(body.result, undefined)
    assert.match(body.error.message, /rate limit/i)
})

test('an upstream JSON-RPC error keeps its code and message', async () => {
    const reply: Reply = (rpc) => rpc.method === 'tools/call'
        ? Response.json({jsonrpc: '2.0', id: rpc.id, error: {code: -32602, message: 'bad arguments'}})
        : null
    const {body} = await callTool(fakeEnv(reply).env)
    assert.equal(body.error.code, -32602)
    assert.match(body.error.message, /bad arguments/)
})

for (const headers of [{'Retry-After': '1'}, {}] as Record<string, string>[]) {
    test(`a short rate limit is waited out (${JSON.stringify(headers)})`, async () => {
        let refusals = 1
        const {env, methods} = fakeEnv((rpc) => rpc.method === 'tools/call' && refusals-- > 0 ? new Response('', {status: 429, headers}) : null)
        const started = Date.now()
        const {body} = await callTool(env)
        assert.equal(body.result.content[0].text, 'thread')
        assert.ok(Date.now() - started >= 950)
        assert.equal(methods.filter((name) => name === 'tools/call').length, 2)
    })
}

test('a tool call that failed for another reason is never sent again', async () => {
    for (const status of [401, 403, 504]) {
        const {env, methods} = fakeEnv(failing('tools/call', status))
        await callTool(env)
        assert.equal(methods.filter((name) => name === 'tools/call').length, 1)
    }
})

test("ChatGPT's own features stay hidden", async () => {
    const text = errorText((await send(fakeEnv(() => null).env, 'tools/call', {name: 'sites.create', arguments: {}})).body)
    assert.match(text, /not available/)
})

test('every tool call leaves one log line with its outcome', async (t) => {
    const lines: string[] = []
    for (const level of ['log', 'warn', 'error'] as const) {
        t.mock.method(console, level, (label: string, line: string) => label === 'tool call' && lines.push(line))
    }
    await callTool(fakeEnv(() => null).env)
    await callTool(fakeEnv(failing('tools/call', 429, {'Retry-After': '30'})).env)
    await callTool(fakeEnv(failing('tools/call', 504)).env)
    await callTool(fakeEnv((rpc) => rpc.method === 'tools/call' ? rpcResult(rpc, {isError: true, content: [{type: 'text', text: 'channel_not_found'}]}) : null).env)
    const logged = lines.map((line) => JSON.parse(line))
    assert.deepEqual(logged.map(({outcome}) => outcome), ['ok', 'rate_limited', 'failed', 'tool_error'])
    assert.ok(logged.every(({tool, durationMs}) => tool === toolName && typeof durationMs === 'number'))
    assert.equal(logged[0].error, undefined)
    assert.equal(logged[3].error, 'channel_not_found')
})
