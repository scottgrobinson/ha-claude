# Changelog

## 0.4.5
- On iPhones, the message box sits at the bottom of the screen again inside Home Assistant, without an empty strip below it.
- Fewer leftover backups: "Ask Claude" backups are deleted after 14 days (option *Delete backups after (days)*), checked at startup and daily. The newest one is always kept, and other backups are never touched.
- Looking at files after changing folder (`cd /config; grep …`) no longer asks for approval or takes a backup.
- Secrets files are also blocked when a command names them without a folder.

## 0.4.4
- Replies to follow-up messages start straight away: each chat keeps its Claude process running between messages instead of starting a new one every time (closed after 10 idle minutes; at most 3 at once).
- Claude asks its questions in the chat as plain text, so you can answer them. Before, it tried a question box the chat can't show, and carried on without an answer.

## 0.4.3
- New app icon and logo.
- Ready for other homes: no household-specific defaults (notification service, protected entities) and a blank starter house-rules file. Existing installs keep their settings and their /config/CLAUDE.md.

## 0.4.2
- On phones, the "Starting…" / "Working…" text no longer shows twice (in the chat and above the message box); it now only appears in the chat.

## 0.4.1
- *Pre-start Claude* is now off by default.

## 0.4.0
- Clear "still working" indicator: animated dots with what Claude is doing (starting, checking devices, reading logs, taking a backup…) whenever nothing else is moving.
- New chats start straight away: one Claude process is kept pre-started with the Home Assistant tools connected (option *Pre-start Claude*).
- Read-only shell commands no longer ask for approval, including ones chained with `;`/`&&` or loops (`for … do … done`) — e.g. reading several add-on logs at once.
- Claude sticks to the problem being asked about and no longer lists unrelated log errors.

## 0.3.1
- Inside Home Assistant on a phone, drop the panel's own header (HA already shows one); the chat list button moves beside the message box.

## 0.3.0
- Prebuilt images on GitHub Container Registry, so installs and updates download instead of building on the Pi.
- Desktop layout: chat list as a permanent sidebar on wide screens, centred reading column, Enter to send.
- Follows the Home Assistant theme (colours and dark/light mode) when opened from the sidebar.

## 0.2.1
- Fix build on newer Supervisors that ignore build.yaml: base image is now set in the Dockerfile.

## 0.2.0
- Non-admins can approve configuration changes themselves (option *Everyone can approve changes*, on by default); protected items still go to an admin.
- Automatic partial backup before the first configuration change in each reply, pruned to the newest *Backups to keep*.
- Admin notification after changes now includes the backup name.
- Protected entities also match their object id (e.g. `notify_household:` in scripts.yaml).
- Git checkpoint diffs work when /config was already clean.

## 0.1.0
- First version: sidebar chat, ha-mcp tools, Supervisor access, approval cards, admin escalation with phone approve/decline, change summaries and notifications, git checkpoints, house rules file, fallback page for when Core is down.
