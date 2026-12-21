#!/bin/zsh
# Sign in to Codex in a throwaway CODEX_HOME and hand that session to the Worker.
# The Worker then owns its own refresh token, separate from ~/.codex.
set -euo pipefail

origin=${CODEX_MCP_REMOTE_ORIGIN:-https://codex-mcp.7si.app}
admin=$(<~/.secrets/codex-mcp-remote/admin_token)
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT

CODEX_HOME=$home codex login -c cli_auth_credentials_store='"file"' "$@"
curl -fsS -X PUT "$origin/admin/credentials" \
    -H "Authorization: Bearer $admin" \
    -H 'Content-Type: application/json' \
    --data-binary @"$home/auth.json"
echo
