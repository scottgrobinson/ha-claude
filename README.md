# Ask Claude for Home Assistant

A Home Assistant add-on that puts a Claude chat in the sidebar, so anyone in the house can get problems diagnosed and fixed — with approvals for every change, and configuration changes routed to an admin.

Built on the Claude Agent SDK (the engine behind Claude Code) and [ha-mcp](https://github.com/homeassistant-ai/ha-mcp), running entirely on the Home Assistant box.

## Install

1. In Home Assistant: **Settings → Apps → App store → ⋮ → Repositories**, add `https://github.com/scottgrobinson/ha-claude`, and close the dialog.
2. Find **Ask Claude** in the app store and **Install** it. The image is prebuilt by GitHub Actions, so it just downloads.
3. Open the **Configuration** tab and add a Claude token or API key and your HA username as an admin, then **Start**.

Updates appear in Home Assistant like any other add-on update.

To build on the device instead (slow on a Pi), fork this repo and delete the `image:` line from `ask_claude/config.yaml`.

Then follow [the add-on docs](ask_claude/DOCS.md) to configure it.

## Layout

```
repository.yaml            add-on repository metadata
ask_claude/
  config.yaml              add-on manifest (permissions, options)
  Dockerfile, run.sh       image: Node 22 + Claude Agent SDK + ha-mcp (Python 3.13 via uv)
  DOCS.md                  shown in the add-on's Documentation tab
  app/
    src/server.js          ingress + fallback HTTP/WebSocket server
    src/agent.js           Claude turns, approvals, escalations, change summaries
    src/policy.js          which tool calls are read / action / change / deny
    src/git.js             /config checkpoints
    src/ha.js              Supervisor + Core API, notifications, event subscription
    src/prompt.js          system prompt
    house-rules.md         starter /config/CLAUDE.md
    public/                the chat UI
    test/                  unit + end-to-end tests (fake SDK, mock Supervisor)
```

## Develop

```
cd ask_claude/app
npm install
npm test
```
