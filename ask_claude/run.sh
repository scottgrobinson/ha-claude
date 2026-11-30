#!/usr/bin/env bash
set -euo pipefail

OPTIONS=/data/options.json
opt() { jq -r "$1 // empty" "$OPTIONS"; }

AUTH_MODE="$(opt .auth_mode)"
if [ "$AUTH_MODE" = "api_key" ]; then
  export ANTHROPIC_API_KEY="$(opt .anthropic_api_key)"
  unset CLAUDE_CODE_OAUTH_TOKEN || true
else
  export CLAUDE_CODE_OAUTH_TOKEN="$(opt .claude_oauth_token)"
  unset ANTHROPIC_API_KEY || true
fi

# Claude Code keeps its sessions/config here so chats survive restarts and updates.
export HOME=/data/home
export CLAUDE_CONFIG_DIR=/data/home/.claude
mkdir -p "$CLAUDE_CONFIG_DIR"

# Stop Claude Code phoning home for updates inside a container.
export DISABLE_AUTOUPDATER=1

echo "[ask_claude] starting (auth: ${AUTH_MODE})"
exec node /app/src/server.js
