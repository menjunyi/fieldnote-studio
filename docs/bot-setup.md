# Fieldnote Telegram Bot setup

## Owner identity

Set FIELDNOTE_TG_OWNER_IDS to your own Telegram numeric user ID. Replace the placeholder below with your own ID; do not use a sample ID.

```text
FIELDNOTE_TG_OWNER_IDS=<YOUR_TELEGRAM_NUMERIC_ID>
```

The bot accepts private chats only and fails closed when the allowlist is missing.

## Runtime data

`FIELDNOTE_RUNTIME_DATA` means different things for the two entry points; they are NOT interchangeable:

- **Host worker (recommended):** a Mac-host-local directory outside the repository, which holds each owner's session ID and memory. It must never point at the VM's guest-only runtimeData.
- **VM entry point (not recommended):** the guest-only runtimeData directory assigned to this dedicated Fieldnote AgentAU Linux VM, which holds private bot memory, pending proposals, and polling offset.

## Bot token

Create the bot in Telegram BotFather or rotate its token there first. Keep the token out of Telegram messages, this chat, the repository, and logs. On your own machine, store only the token in a regular file inside a directory accessible only to your user (directory mode 0700, file mode 0600, owned by you). Choose the path locally; do not send it here. Set FIELDNOTE_TG_TOKEN_FILE to that file path, never to the token value.

## VM entry point (not recommended for the owner bot)

The repository also contains a VM-only entry point, `scripts/fieldnote-telegram-bot.mjs`, which runs **inside the isolated AgentAU Linux VM** and calls Agentaus directly. The setup information below is for reference only; it is **not** the path recommended for the owner bot because the VM has no reachable Harness API. The recommended path is the HOST worker in the next section.

This guide does not start the VM entry point and does not configure the VM's Agentaus credentials. The process must refuse to poll when required configuration is missing.

## Host worker (Mac host) — recommended

The HOST worker is a bridge that runs on the **Mac host** (the machine where the AgentAU Workbench UI runs), never inside the isolated VM. It reuses the existing Telegram long-poll transport (`lib/bot-transport.js`) with the same fail-closed private numeric **owner gate** (`lib/bot-gate.js`) and the same rotated-token file checks (`lib/bot-config.js`). It does **not** call Agentaus directly and does **not** need the VM's `AGENTAUS_BASE_URL` / `AGENTAUS_API_KEY`. Instead it relays owner messages to the loopback-only AgentAU Workbench UI API at **http://127.0.0.1:9422**.

### HOST worker environment variables

The host worker's implementation reads exactly these variables:

- `FIELDNOTE_TG_OWNER_IDS` — comma-separated numeric Telegram user IDs for the owner allowlist. Set this to **your own** numeric Telegram ID; the bot accepts private chats only and fails closed when it is missing.
- `FIELDNOTE_RUNTIME_DATA` — a **host-local directory outside the repository** (e.g. under your home directory). It holds private per-owner session IDs and memory. The worker fails closed if it is not set. Keep it out of the Git repository.
- `FIELDNOTE_TG_TOKEN_FILE` — path to the **rotated** Telegram bot token file. The token rules shown in the **Bot token** section below apply. Never set this to the token value, and never paste the token anywhere.
- `FIELDNOTE_TG_BOT_USERNAME` — **optional, NON-SECRET** public bot username used only for group/supergroup `@mention` gating. A leading `@` is stripped and the value is compared case-insensitively; it must be a single token (no whitespace, no embedded `@`). When unset, empty or invalid, group mentions are impossible and the bot fails closed to private chat only. This is not a credential and must not be treated as one.

### Bot token (safe token-file rules, referenced above)

Create or rotate the bot token in Telegram BotFather first. Keep the token out of Telegram messages, this chat, the repository, and logs. On your own machine, store **only the token** in a regular file inside a directory accessible only to your user: **directory mode 0700, file mode 0600, owned by you**. Choose the path locally; do not send it here. Set `FIELDNOTE_TG_TOKEN_FILE` to that file path, never to the token value.

### Start the host worker (after token+ID are ready)

1. Start the AgentAU Workbench so it is listening on **http://127.0.0.1:9422** (loopback only). The worker is **not started automatically** — nothing in this repository starts it.
2. From this repository on the Mac host, with the three variables above exported in the shell environment, run:

```text
node scripts/fieldnote-telegram-host-worker.mjs
```

The worker fails closed (exits non-zero) before any network I/O if `FIELDNOTE_RUNTIME_DATA` is unset or the owner allowlist / token file are not configured.

The worker uses `FIELDNOTE_RUNTIME_DATA` on the host for private per-owner session IDs and minimal bot state, outside the repository. It never stores credentials or the full Telegram transcript.

### Owner memory commands

The host worker implements three owner-only memory commands, each scoped to the individual owner who sends it. Notes are stored per owner under `FIELDNOTE_RUNTIME_DATA/host-worker/memory/` (outside the repository), bounded in size, written atomically, and held with directory mode 0700 / file mode 0600 to the current user. They are never stored in the repository, logs, or Telegram messages.

- `/remember <text>` — store an explicit note for you. Limits: 1000 characters per note, 50 notes per owner, 20000 total characters. `Nothing was changed` is replied if a limit is exceeded.
- `/memory` — show only YOUR stored notes (numbered) and whether you have an active Harness session. No other owner's notes are shown.
- `/forget` — clear ONLY your notes and start/switch to a fresh Harness session via the documented `POST /api/session`. The old session's server-side history is NOT deleted (there is no documented delete endpoint); the worker simply stops referencing it and begins a new clean session. All other owners' sessions and notes are preserved.

Your notes are included in YOUR Harness message context only (prefixed to your forwarded message). They are never included in another owner's context, and ordinary messages, skill requests, code edits and deploy requests are otherwise forwarded unchanged through the existing documented `/api/chat` flow so the Harness retains its normal confirmation controls.

Security contract of the host worker:

- Default-deny: only PRIVATE chat messages from the numeric owner allowlist reach the Harness.
- GET /api/state is filtered in memory strictly to the saved per-owner sessionId; only that session's final assistant response is relayed. Tool logs, other sessions, credentials and the full transcript are never relayed or stored.
- Owner allowlisting is NOT blanket approval to deploy. Owner messages are submitted to the saved Harness session so the Harness answers Fieldnote questions, invokes discovered repository skills, edits repo code, and handles explicitly requested deploy tasks under the Harness's normal confirmation rules (proposed diff + explicit confirmation).
- Computer/browser capabilities: when the host worker is started as the real entry point, it makes a single POST /api/settings call to http://127.0.0.1:9422 with `{computer:true,browser:true}` before Telegram polling begins. If that call fails, the worker refuses to start (exits non-zero). 127.0.0.1:9422 is the Fieldnote Studio dedicated workbench; the setting affects that Workbench. Message bodies are never read or classified for capability intent: owner private-chat messages are handed to the Harness LLM, which decides how to interpret and execute each request.
- The host worker is not started automatically, and VM egress is still blocked by provisioning, so the host worker is the recommended entry point.
- The worker FAILS CLOSED if the state response has no reliably identifiable final assistant answer; that limitation is documented rather than guessed.
- The worker never calls Agentaus directly, never starts polling on import, and never edits network isolation.

## Current limits

The project skill fieldnote-content is for evidence-grounded topic and copy drafts only; it must never publish automatically. The owner-only memory commands are handled by the service layer. Changes and publishing require explicit owner confirmation. The host bridge worker relays owner messages to the loopback Harness UI so the Harness can edit the repository and handle explicitly requested deploy tasks under its normal confirmation rules; deploying still requires the Harness's explicit confirmation even for allowlisted owners. A configured token does not grant those capabilities by itself.
