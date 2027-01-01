# Ask Claude

A chat panel in the Home Assistant sidebar where anyone in the house can ask Claude to find and fix problems. Claude can see everything (states, history, automation traces, logs, Zigbee/Z-Wave health, add-ons, backups, config files) but every change needs a tap to approve, and configuration changes go to an admin.

## Set up

1. **Get a Claude token.** On any computer with Claude Code installed, run `claude setup-token` and sign in with the Claude Pro/Max account Ask Claude should use. Copy the token it prints (valid for about a year). Alternatively set *Sign-in method* to `api_key` and use an Anthropic API key.
2. **Configure the add-on** (Configuration tab):
   - *Claude token*: paste the token.
   - *Admins*: your Home Assistant **username** (e.g. `alex`), not your display name.
   - *Notification service* / *Extra notification data*: how admins get told about approvals. For example `notify.mobile_app_your_phone`, or a script of your own plus JSON data it needs. Leave blank to turn notifications off.
3. **Start** the add-on and turn on *Show in sidebar*. Open **Ask Claude** from the sidebar.
4. **Edit the house rules.** On first start the add-on creates `/config/CLAUDE.md` with starter notes. Claude reads it at the start of every chat; keep it accurate.

## Who can approve what

| What Claude wants to do | Who approves |
|---|---|
| Look at anything (states, history, traces, logs, files) | Nobody — runs straight away |
| Operational fix: restart an add-on or HA, reload, run a service, take a backup | The person chatting |
| Configuration change: edit files/automations/scripts/helpers/dashboards, install/update/remove, restore a backup, shell commands that write | The person chatting, after an automatic backup (see below) |
| Anything touching a protected entity or keyword | **An admin**, unless an admin is the one chatting |
| Secrets, tokens, login data | Never |

Before the first configuration change in each reply, Claude takes a partial backup of Home Assistant (config and `.storage`, without the history database so it's quick). If the backup fails, the change isn't made. Only the newest *Backups to keep* backups named "Ask Claude …" are kept, and those older than *Delete backups after (days)* (14 by default) are deleted, except the newest one. Your own backups are never touched.

After every reply that changed something, the chat shows a "Changes made" summary. If a non-admin made the changes, admins get a notification listing them and the backup name, so they can check.

Turn off *Everyone can approve changes* to send all configuration changes to an admin instead.

When something goes to an admin, they get a phone notification with **Approve** / **Decline** buttons, and a banner in the panel. Once approved, Claude carries on in the original chat and makes exactly that change.

Admins can see every chat in the chat list, so you can read back what happened while you were away.

## Undoing changes

With *Git checkpoints* on, `/config` is committed before and after each change (a git repo and a sensible `.gitignore` are created if you don't have one; secrets and `.storage` are never committed). Each "Changes made" summary shows the checkpoint to go back to, e.g. ask Claude: *"undo the change from checkpoint a1b2c3d"*.

Things stored in `.storage` (UI-created helpers, dashboards, integration settings) aren't in git; for those, restore the "Ask Claude …" backup taken before the change (Settings → System → Backups).

## When Home Assistant itself won't start

The sidebar panel goes through Home Assistant, so it disappears if HA Core is down. For that case:

1. Set a *Fallback password*.
2. In the *Network* section, map port `8098` (e.g. to `8098`).
3. Bookmark `http://<your-ha-ip>:8098` on the phone/computer that will use it.

The fallback page works even when Core is down: Claude can read the startup error, run a config check, roll back the last change and restart Core. Anyone with the fallback password approves changes themselves, so only share it with people you trust. It's LAN only — don't port-forward it.

## Notes and limits

- Each chat runs Claude Code plus the ha-mcp server inside this add-on; expect a few hundred MB of RAM while a chat is working.
- Usage comes out of the Claude plan (or API key) you signed in with.
- If your notification script doesn't accept `push_actions` as a list of `{action, title}`, the message is re-sent without buttons; approve from the panel instead.
- The secrets guard blocks direct reads of `secrets.yaml`, auth files and tokens. It can't catch every indirect route (e.g. a recursive grep over `/config`), so keep real secrets in `secrets.yaml` rather than inline.
- This is an unofficial add-on, not made by Anthropic or Home Assistant.
