# Fieldnote Telegram Bot setup

## Local runtime snapshot — 29 November 2026

The managed Mac service runs a frozen release from `~/.local/share/fieldnote-harness-bot/current`. Each release folder holds a `runtime-manifest.json` with the SHA-256 of every file and a digest of that list. The current release passed 104 Bot tests.

Live checks on 29 November 2026, in the private chat and in a test group:

- `/start`, `/help` and `/invite` are answered by the worker itself, bare or addressed as `/start@<bot-username>`. In a group, `/invite` posts the QR code and link there.
- English questions get English answers. The booking question returns "eight (8) guests … at least two days in advance" from shared project memory. A question about Fieldnote's functions is answered from `README.md`.
- Chinese and French questions get "Sorry, this language is not supported. Please send your message in English."
- A group message that neither mentions the bot nor addresses a command to it gets no reply.
- Members other than the owner received answers in the group.

Telegram-initiated code edits, production deployment and a full-machine restart are not accepted yet.

The installed LaunchAgent is `com.junyi.fieldnote-harness-bot`, configured for the user's login session. Its health endpoint is loopback-only `http://127.0.0.1:9472/healthz`; no new remote route was enabled. A login-start configuration is not evidence of a tested full reboot. Do not run a second poller with the same Bot token while this service is active.

## Owner identity and group access

Set FIELDNOTE_TG_OWNER_IDS to your own Telegram numeric user ID. Replace the placeholder below with your own ID; do not use a sample ID.

```text
FIELDNOTE_TG_OWNER_IDS=<YOUR_TELEGRAM_NUMERIC_ID>
```

Private chat accepts only the allowlisted owner. In a group or supergroup, a message is accepted only when it either starts with a command addressed to this bot (`/ask@<bot-username> …`) or carries an exact `@<bot-username>` mention entity. Both checks read Telegram entities; there are no natural-language heuristics.

`FIELDNOTE_TG_GROUP_ACCESS` controls who can send those group messages:

- unset, or any other value: only the owner allowlist (fail closed);
- `any`: every human group member. Messages from bots, and from anonymous admins or channels posting as the chat, are still refused.

The Mac deployment sets `FIELDNOTE_TG_GROUP_ACCESS=any` by owner decision. Every group member then gets the same Harness session capabilities as the owner, including computer and browser control.

Telegram group privacy mode is **disabled** for the Bot in BotFather. With privacy mode on, Telegram delivers addressed commands but not plain `@mentions`, so mentions would never reach the worker.

## Language

The Bot supports English only. The bridge instruction tells the model to check whether the message is English. If it is not, the model returns exactly "Sorry, this language is not supported. Please send your message in English." and takes no other action; the model makes this decision, not keyword code. The worker also checks its own outgoing text: a reply that contains letters outside the Latin script is replaced with a fixed English error and never sent.

For business questions, the instruction tells the model to answer from shared project memory first, then search the workspace before it asks the user for more information.

## Runtime data

`FIELDNOTE_RUNTIME_DATA` means different things for the two entry points; they are NOT interchangeable:

- **Host worker (recommended):** a Mac-host-local directory outside the repository, which holds each owner's session ID and memory. It must never point at the VM's guest-only runtimeData.
- **VM entry point (not recommended):** the guest-only runtimeData directory assigned to this dedicated Fieldnote AgentAU Linux VM, which holds private bot memory, pending proposals, and polling offset.

## Bot token

Reuse the intended existing Bot identity. The current Mac deployment uses an encrypted AWS SSM SecureString record and holds the decrypted token only in startup process memory. Keep token values out of messages, source, arguments, screenshots and logs. The older restricted token-file route below is compatibility information, not the active deployment. Resume Telegram acceptance only after the intended Bot credential has been refreshed through the local secure credential workflow.

## VM entry point (not recommended for the owner bot)

The repository also contains a VM-only entry point, `scripts/fieldnote-telegram-bot.mjs`, which runs **inside the isolated AgentAU Linux VM** and calls Agentaus directly. The setup information below is for reference only; it is **not** the path recommended for the owner bot because the VM has no reachable Harness API. The recommended path is the HOST worker in the next section.

This guide does not start the VM entry point and does not configure the VM's Agentaus credentials. The process must refuse to poll when required configuration is missing.

## Host worker (Mac host) — recommended

The HOST worker is a bridge that runs on the **Mac host** (the machine where the AgentAU Workbench UI runs), never inside the isolated VM. It reuses the existing Telegram long-poll transport (`lib/bot-transport.js`) with the gate in `lib/bot-gate.js` (see **Owner identity and group access**) and fail-closed credential selection (`lib/bot-config.js`): the current deployment uses the startup-only AWS SecureString loader; the restricted token-file path remains a compatibility option. It does **not** call Agentaus directly and does **not** need the VM's `AGENTAUS_BASE_URL` / `AGENTAUS_API_KEY`. Instead it relays owner messages to the loopback-only AgentAU Workbench UI API at **http://127.0.0.1:9422**.

### HOST worker environment variables

Common host-worker settings are listed below. Optional working-tree features are not automatically included in the accepted runtime snapshot.

- `FIELDNOTE_TG_OWNER_IDS` — comma-separated numeric Telegram user IDs for the owner allowlist. Set this to **your own** numeric Telegram ID. The bot accepts PRIVATE chat from an allowlisted owner, plus GROUP/SUPERGROUP messages from an allowlisted owner that carry an exact `@mention` of the bot; it fails closed when the allowlist is missing.
- `FIELDNOTE_RUNTIME_DATA` — a **host-local directory outside the repository** (e.g. under your home directory). It holds private per-owner session IDs and notes, plus a separate owner-managed shared project memory. Group requests follow the gate in **Owner identity and group access**; group sessions are keyed by sender+chat, shared project facts are read-only in groups, and private owner notes are never included. The worker fails closed if it is not set. Keep it out of the Git repository.
- `FIELDNOTE_TG_TOKEN_FILE` — legacy fallback path used only when no AWS parameter is selected; never used by the current Mac deployment. It must point to the **rotated** Telegram bot token file. The token rules shown in the **Bot token** section below apply. Never set this to the token value, and never paste the token anywhere.
- `FIELDNOTE_TG_GROUP_ACCESS` — optional. `any` lets every human group member use the Bot; anything else keeps the owner allowlist.
- `FIELDNOTE_TG_BOT_USERNAME` — **optional, NON-SECRET** public bot username used for group/supergroup `@mention` gating and the private `/invite` QR. A leading `@` is stripped and the value is compared case-insensitively; it must be a single token (no whitespace, no embedded `@`). When unset, empty or invalid, group mentions are impossible and the bot fails closed to private chat only; `/invite` also reports that the username is not configured. This is not a credential and must not be treated as one.

### Current AWS credential source

- `FIELDNOTE_TG_TOKEN_PARAMETER`: an exact reference below `/codex/credentials/` to a Standard SecureString JSON record containing `token`, `botId` and `username`.
- `FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT`: the expected 12-digit AWS account. The loader checks STS identity before reading the parameter.
- `AWS_PROFILE` and `AWS_REGION`: the selected local AWS profile and region; defaults are `default` and `ap-southeast-2`.
- `FIELDNOTE_TG_EXPECTED_BOT_ID`: optional expected Bot identity; configure it for the intended Bot. `FIELDNOTE_TG_BOT_USERNAME` is also checked when supplied.
- `FIELDNOTE_TG_HEALTH_PORT`: optional loopback health port. The managed Mac deployment uses `9472`; no listener is created when unset.

An AWS load or identity failure is a hard failure; it never falls back to a token file. No credential is retrieved on module import. `lib/bot-aws-token.js` bounds command runtime and suppresses raw command errors and secret output.

### Legacy token-file compatibility rules

Create or rotate the bot token in Telegram BotFather first. Keep the token out of Telegram messages, this chat, the repository, and logs. On your own machine, store **only the token** in a regular file inside a directory accessible only to your user: **directory mode 0700, file mode 0600, owned by you**. Choose the path locally; do not send it here. Set `FIELDNOTE_TG_TOKEN_FILE` to that file path, never to the token value.

### Start the host worker (after token+ID are ready)

1. Start the AgentAU Workbench so it is listening on **http://127.0.0.1:9422** (loopback only). Importing repository modules does not start a worker. The Mac deployment has a separately registered login LaunchAgent; keep only one consumer per Bot.
2. From this repository on the Mac host, with owner/runtime settings and the selected credential-source settings exported in the shell environment, run:

```text
node --network-family-autoselection-attempt-timeout=2000 scripts/fieldnote-telegram-host-worker.mjs
```

Missing runtime data, owner identity or credential-source configuration fails closed. The AWS route validates identity and retrieves the encrypted token at startup before polling. The Node connection-attempt parameter above was verified against Telegram on this host; it does not disable TLS validation.

The worker uses `FIELDNOTE_RUNTIME_DATA` on the host for private per-owner session IDs, private owner notes, and shared project facts, outside the repository. Group requests follow the gate in **Owner identity and group access** and use an isolated sender+chat session. They can use the shared project facts but never receive private owner notes. The worker never stores credentials or the full Telegram transcript.

### Owner memory commands

The host worker implements three owner-only memory commands, each scoped to the individual owner who sends it, for PRIVATE chat only. Notes are stored per owner under `FIELDNOTE_RUNTIME_DATA/host-worker/memory/` (outside the repository), bounded in size, written atomically, and held with directory mode 0700 / file mode 0600 to the current user. They are never stored in the repository, logs, or Telegram messages. `/remember`, `/memory` and `/forget` are never handled from a group; private notes are never appended to a group request. Each owner+chat pair uses its own isolated Harness session so one chat can never read another chat's or the owner's private notes.

- `/remember <text>` — store an explicit note for you. Limits: 1000 characters per note, 50 notes per owner, 20000 total characters. `Nothing was changed` is replied if a limit is exceeded.
- `/memory` — show only YOUR stored notes (numbered) and whether you have an active Harness session. No other owner's notes are shown.
- `/new-session` — start a clean Harness context for you while keeping your private notes. The old session history is not deleted; it is no longer used.
- `/forget` — clear ONLY your notes and start/switch to a fresh Harness session via the documented `POST /api/session`. The old session's server-side history is NOT deleted (there is no documented delete endpoint); the worker simply stops referencing it and begins a new clean session. All other owners' sessions and notes are preserved.

Your notes are included only in YOUR forwarded Harness context (PRIVATE chat only). They are never included in another owner's context or any group/supergroup context. Ordinary messages, skill requests, code edits and deploy requests are otherwise forwarded unchanged through the existing documented `/api/chat` flow so the Harness retains its normal confirmation controls. Group requests are keyed by the owner+chat pair so each chat's Harness session is isolated.

### Shared Fieldnote project memory

Shared project facts are separate from private owner notes. Only an allowlisted owner can manage them, and only in a private chat. They are stored in `FIELDNOTE_RUNTIME_DATA/host-worker/shared-project-memory.json`, bounded and atomically written with directory mode 0700 and file mode 0600. Each fact keeps its source, Telegram update ID when available, and created/updated timestamps. The store contains approved facts, not full chat transcripts.

- `/project-memory list` — list saved project facts and their IDs.
- `/project-memory add <verified fact>` — add one owner-confirmed fact.
- `/project-memory edit <id> <replacement fact>` — replace a selected fact.
- `/project-memory remove <id>` — remove a selected fact.
- `/project-memory search <text>` — literal search through saved facts.

Private and exact-mention group requests can use this shared memory. Group users cannot add, edit, remove, or list it through commands; private owner notes remain private and are never included in group requests.

### Add the bot to a group

Set the public `FIELDNOTE_TG_BOT_USERNAME` value (without a token) and send `/invite` in the bot's private chat. The bot returns a PNG QR code and its `t.me/<username>?startgroup=true` link, which opens Telegram's Add to Group flow. The QR contains a public bot username only; it does not contain the bot token. `/invite` (or `/invite@<bot-username>`) in a group posts the same QR code and link in that group.

Security contract of the host worker:

- Default-deny: only PRIVATE chat messages from the numeric owner allowlist, or GROUP/SUPERGROUP messages that start with a command addressed to the bot or carry an exact `@mention` of it, from senders allowed by `FIELDNOTE_TG_GROUP_ACCESS`, reach the Harness. Each group conversation is isolated by the owner+chat pair; it may receive shared project facts but never private owner notes, and there is no session reuse across chats.
- Paged `GET /api/state` is validated against the saved session and this submission's accepted event. Only its bounded structured completion is returned, never another session, arbitrary tool output or an old answer. Timeout and uncertain outcomes are reported without automatic POST resubmission.
- Owner allowlisting is NOT blanket approval to deploy. Owner messages are submitted to the saved Harness session so the Harness answers Fieldnote questions, invokes discovered repository skills, edits repo code, and handles explicitly requested deploy tasks under the Harness's normal confirmation rules (proposed diff + explicit confirmation).
- Computer/browser capabilities are configured per session with `{sessionId, computerEnabled:true, browserEnabled:true}` before submitting chat. New, reused and `/forget` sessions all follow this contract; there is no global startup `{computer:true,browser:true}` call. Message intent remains an LLM decision under the existing authorization rules.
- A managed Mac login service is installed separately from the repository. The Bot runs on the host, while Harness shell execution remains inside the existing isolated VM boundary.
- The worker FAILS CLOSED if the state response has no reliably identifiable final assistant answer; that limitation is documented rather than guessed.
- The worker never calls Agentaus directly, never starts polling on import, and never edits network isolation.

## Cursor migration and recovery boundary

`bot-transport/offset.json` now uses `{schemaVersion:2,nextOffset,updatedAt}`. `nextOffset` is the next unprocessed Telegram update ID, not the inclusive last received ID. Empty polls do not advance it. Corrupt or legacy state fails before fetching; never delete or reset it just to make polling work. Reconcile the last handled message and effect first, then perform an explicit migration that preserves pending requests.

Cursor writes are atomic, and seen IDs are consumed only after a successful cursor commit. Seven restart/failure regressions cover the cursor behavior. This does not implement a durable accepted-task inbox, effect receipts or full crash recovery, and does not guarantee exactly-once or at-least-once task completion.

## Current limits

The project skill fieldnote-content is for evidence-grounded topic and copy drafts only; it must never publish automatically. The owner-only memory commands are handled by the service layer. Changes and publishing require explicit owner confirmation. The host bridge worker relays owner messages to the loopback Harness UI so the Harness can edit the repository and handle explicitly requested deploy tasks under its normal confirmation rules; deploying still requires the Harness's explicit confirmation even for allowlisted owners. A configured token does not grant those capabilities by itself.
