// ChatGPT refused or failed an HTTP request. The message is shown to the calling agent, so it states the cause and what to do next.
export class UpstreamError extends Error {
    readonly status: number

    constructor(status: number, retryAfterSeconds: number | null) {
        super(describe(status, retryAfterSeconds))
        this.name = 'UpstreamError'
        this.status = status
    }
}

// Other statuses (for example 404 for an ended session) keep the MCP SDK's own handling.
export function isUpstreamFailure(status: number): boolean {
    return status === 401 || status === 403 || status === 429 || status >= 500
}

function describe(status: number, seconds: number | null): string {
    if (status === 429) {
        return `Rate limited by ChatGPT (HTTP 429). ${seconds === null ? 'Wait before retrying; ChatGPT did not say how long.' : `Retry after ${seconds} seconds.`}`
    }
    if (status === 401) {
        return 'ChatGPT rejected the stored Codex sign-in (HTTP 401). Retry once; if it fails again, the owner must run scripts/login.sh.'
    }
    if (status === 403) {
        return 'ChatGPT refused the request (HTTP 403). Retrying is unlikely to help; the account or the codex-egress proxy may be blocked.'
    }
    return `ChatGPT or the proxy in front of it failed (HTTP ${status}). The action may or may not have run; check before repeating a write.`
}

// Retry-After is either seconds or an HTTP date.
export function parseRetryAfter(value: string | null): number | null {
    if (!value) {
        return null
    }
    const seconds = /^\d+$/.test(value.trim()) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000)
    return Number.isFinite(seconds) ? Math.max(0, seconds) : null
}
