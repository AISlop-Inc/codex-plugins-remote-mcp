#!/bin/zsh
# Generate ADMIN_TOKEN once, keep it in ~/.secrets, and upload it to the Worker.
set -euo pipefail

dir=~/.secrets/codex-mcp-remote
mkdir -p $dir
chmod 700 $dir
[[ -s $dir/admin_token ]] || { openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48 > $dir/admin_token; chmod 600 $dir/admin_token; }

cd ${0:A:h}/..
pnpm exec wrangler secret put ADMIN_TOKEN < $dir/admin_token
echo "ADMIN_TOKEN stored in $dir and uploaded."
