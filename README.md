# codex-mcp-remote

A Cloudflare Worker that exposes the ChatGPT/Codex remote MCP server (`https://chatgpt.com/backend-api/ps/mcp`) at `https://codex-mcp.7si.app/mcp`.

- Cloudflare Access (Managed OAuth) protects `/mcp`; the Worker verifies the Access JWT and derives a per-client profile from the OAuth redirect URI.
- Codex credentials live in the `CodexAuth` Durable Object. A daily cron refreshes the session ahead of expiry, and `scripts/login.sh` uploads a fresh `auth.json`.
- Upstream requests leave through a Workers VPC service (`EGRESS`) to the `codex-egress` proxy in the cluster, because `chatgpt.com` rejects Workers egress.
- ChatGPT's own features (`sites`, `chatgpt_space`, `pets`, `automations`, `plugin_management`, ...) are hidden from every client; only connectors to outside services are exposed. The list is `hiddenNamespaces` in `src/bridge.ts`.
- `ConnectorSettings` stores per-profile disabled connectors and default accounts. The extra `connector_settings.*` tools list, enable/disable, and set default accounts for those connectors.

## Development

Requires Node.js and pnpm.

```sh
pnpm install
pnpm check
pnpm dev
```

## Deployment

The Worker is deployed to the Cloudflare account configured in `wrangler.jsonc`.

```sh
pnpm deploy
```

Secrets are not in the repository:

- `ADMIN_TOKEN` — bearer token for `/admin/*` (see `scripts/setup-secrets.sh`).
- Codex credentials — uploaded with `scripts/login.sh`, which signs in to Codex in a throwaway `CODEX_HOME` and `PUT`s the resulting `auth.json` to `/admin/credentials`.

## Admin endpoints

All require `Authorization: Bearer <ADMIN_TOKEN>`.

- `PUT /admin/credentials` — replace the stored Codex credentials.
- `GET /admin/status` — credential status (configured, refreshable, expiry, last refresh).
- `GET /admin/connectors` — per-profile disabled connector settings.
- `POST /admin/refresh` — force a token refresh.

## License

[MIT](LICENSE)
