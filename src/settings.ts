import {DurableObject} from 'cloudflare:workers'
import type {Env} from './env.ts'

// Which ChatGPT connectors each client profile has switched off.
export class ConnectorSettings extends DurableObject<Env> {
    async disabled(profile: string): Promise<string[]> {
        return await this.ctx.storage.get<string[]>(key(profile)) ?? []
    }

    async setEnabled(profile: string, connectorIds: string[], enabled: boolean): Promise<string[]> {
        const current = new Set(await this.disabled(profile))
        for (const id of connectorIds) {
            if (enabled) {
                current.delete(id)
            } else {
                current.add(id)
            }
        }
        const next = [...current].sort()
        await this.ctx.storage.put(key(profile), next)
        return next
    }

    // Connector ID -> link_id used when a multi-account tool is called without link_id.
    async defaultLinks(profile: string): Promise<Record<string, string>> {
        return await this.ctx.storage.get<Record<string, string>>(linkKey(profile)) ?? {}
    }

    async setDefaultLink(profile: string, connectorId: string, linkId: string | null): Promise<Record<string, string>> {
        const next = {...await this.defaultLinks(profile)}
        if (linkId) {
            next[connectorId] = linkId
        } else {
            delete next[connectorId]
        }
        await this.ctx.storage.put(linkKey(profile), next)
        return next
    }

    async profiles(): Promise<Record<string, string[]>> {
        const entries = await this.ctx.storage.list<string[]>({prefix: 'disabled:'})
        return Object.fromEntries([...entries].map(([name, ids]) => [name.slice('disabled:'.length), ids]))
    }
}

function key(profile: string): string {
    return `disabled:${profile}`
}

function linkKey(profile: string): string {
    return `default-link:${profile}`
}
