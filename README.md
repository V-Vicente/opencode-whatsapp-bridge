# opencode-whatsapp-bridge

**WhatsApp ↔ OpenCode bridge with human approval of permissions right in WhatsApp.**

Português (BR): [README.pt-BR.md](README.pt-BR.md)

Connects WhatsApp conversations (via [WAHA](https://waha.devlike.pro/) running locally) to an `opencode serve` server. When the agent needs to do something sensitive (shell, file writes), the permission question becomes a WhatsApp message — you reply **YES (SIM)**, **NO (NÃO)** or **ALWAYS (SEMPRE)** and the decision goes back to OpenCode. No answer within the timeout? **Rejects** (fail-closed).

> Note: WhatsApp commands are in Portuguese by design (`/mode autonomo`, `/chat allow`, `SIM/NÃO/SEMPRE`). This README translates them for readability but the commands themselves don't change.

## Architecture

```
┌──────────────┐  webhook (HTTP)   ┌─────────────────────────────┐  Basic auth      ┌───────────────┐
│ WhatsApp      │ ⇄  X-Api-Key     │  Bridge (Node 24 + TS)      │ ⇄  permission    │ opencode serve│
│ (you + bot)   │   WAHA local     │  · webhook :8932 (127.0.0.1)│    .asked events │  (local :4096)│
└──────────────┘                   │  · SQLite (ALWAYS rules)    │                  └───────────────┘
                                   │  · live QR :8933 (127.0.0.1)│
                                   └─────────────────────────────┘
```

**Permission flow (`ask` mode, chats with `full` access level):**

1. Bridge creates the OpenCode session with an `ask` ruleset.
2. OpenCode emits a `permission.asked` event (SSE).
3. Bridge posts the question in the WhatsApp chat: *who* asked, *what* (subagents included — subagent permission propagates and shows the requester).
4. You reply: **SIM** → `once` · **SEMPRE** → `always` (persisted in SQLite, auto-answered without WhatsApp) · **NÃO** → `reject`.
5. Timeout (`PERMISSION_TIMEOUT_MS`, default 60s) → **`reject`**. Always fails to the safe side.

## Features

- **Bot modes**: `restrito` (default — authorized chats only) and `autonomo` (every individual conversation replies; groups never join without explicit registration).
- **Per-chat access levels**: `conversar` (chat only, executes nothing) and `completo` (chat + run tools, with the 🔐 SIM/NÃO/SEMPRE flow).
- **Auto-chat (message yourself)** as the bot's administration channel.
- **Permission modes**: `ask` (asks in the chat), `deny-all` and `allow` (`PERMISSION_MODE`).
- **SIM/NÃO/SEMPRE question** posted in the chat; **timeout → reject** (fail-closed).
- **ALWAYS rules persisted** in SQLite with local auto-answer (no WhatsApp dependency).
- **Multi-chat**: owners, chats and admins in the store, including the owner's self-chat ("message yourself").
- **Audit**: every configuration change goes to `config_audit` with the real actor.
- **Subagents**: permission propagates and the question shows who asked.
- **Anti-echo by message id** (`SentIds`) + dedupe — the bridge never reacts to its own messages.
- **Message rate limit** (`RATE_LIMIT_PER_MIN`).
- **Live QR**: local login page to scan the QR (`wa-bridge login`).
- **Webhook with optional token** (`BRIDGE_WEBHOOK_TOKEN`).

## Bot modes

The bridge has **two global modes** (set from WhatsApp via `/mode`, persisted in SQLite — survives restarts; **there is no env var for the mode**):

| Mode | Behavior |
|---|---|
| `restrito` (default) | Only **registered/authorized** conversations reach the agent. Unauthorized chats are **silently ignored** (logged, no reply). |
| `autonomo` | **Every individual conversation** reaches the agent, entering with the `conversar` level. Groups **never** join without explicit registration. |

Always ignored, in any mode: `status@broadcast`, `@broadcast`, `@newsletter` and `@meta.ai`.

## Per-chat access levels

Each authorized conversation has an **access level**:

| Level | Behavior |
|---|---|
| `conversar` (`chat`) | Chat only. The agent session is created with permissions **denied** — no permission question ever reaches WhatsApp. |
| `completo` (`full`) | Chat **+** run tools/subagents, with the current 🔐 SIM/NÃO/SEMPRE flow. |

> ⚠️ **Changing the level of an already-authorized chat requires `/reload`.** The session is created when the chat first engages; a reused session is immune to the level change until reloaded.

## Auto-chat (administration)

The **bot's self-chat** ("message yourself") is the **administration channel**. There the owner runs configuration commands; every action is audited in `config_audit` with the JID of who actually executed it.

### Configuration commands (owner only, in the auto-chat)

```
/chat status                        current mode + summary
/chat allow <num|name> [conversar|completo]   authorizes a chat (default: conversar)
/chat deny <num|name>               revokes a chat's authorization
/chat list                          lists authorized chats and levels
/mode autonomo|restrito             switches the bot mode (/mode alone shows the current one)
/admin allow <num>                  adds an admin
/admin deny <num>                   removes an admin
/admin list                         lists admins
```

### Admins

Contacts on the admin list (default **empty**) can use `/chat *` and `/mode *` **from their own chat** (no need for the auto-chat). `/admin *` commands are **owner-only, in the auto-chat**. Outside the auto-chat, an owner using `/chat *` gets an educational warning (nothing runs).

## Requirements

- **Node >= 24**
- **WAHA** running locally (source or Docker), with API key.
- **opencode serve** locally (validated version is 2.4.x).

## Installation

```bash
git clone https://github.com/G4lile00/opencode-whatsapp-bridge.git
cd opencode-whatsapp-bridge
npm ci
npm run build
```

Set the environment variables (see `.env.example` and the table below) and start the bridge:

```bash
npm run dev        # development (tsx watch)
# or, after the build:
node dist/index.js
```

## Configuration

All variables (defaults in `src/config.ts`; full example in `.env.example`):

| Variable | Default | Required | Description |
|---|---|---|---|
| `WAHA_URL` | `http://127.0.0.1:3000` | no | WAHA base URL. |
| `WAHA_API_KEY` | — | **yes** | WAHA API key (`X-Api-Key` header). |
| `WAHA_SESSION` | `bridge` | no | WhatsApp session name in WAHA. |
| `GROUP_NAME` | `IA` | no | Target group name, resolved to a JID at boot via WAHA. |
| `GROUP_JID` | — | no | Manual override of the group JID (must end in `@g.us`). Empty + `GROUP_NAME` set → resolved at boot. |
| `OWNER_JIDS` | — | in `ask` mode | Comma-separated owner JIDs/numbers (`number@s.whatsapp.net` or `@lid`). Only owners approve and run commands. |
| `BOT_NAME` | `OpenCode` | no | Name shown in permission questions on WhatsApp. |
| `BOT_JID` | — | recommended | Bot JID (plain number or JID). Required for multi-chat, auto-chat and self-chat anti-echo. |
| `OPENCODE_URL` | `http://127.0.0.1:4096` | no | `opencode serve` URL. |
| `OPENCODE_DIRECTORY` | — | no | Working directory of OpenCode sessions. |
| `OPENCODE_USERNAME` / `OPENCODE_PASSWORD` | — | recommended | `opencode serve` basic auth. |
| `PERMISSION_MODE` | `ask` | no | `ask` \| `deny-all` \| `allow`. |
| `PERMISSION_TIMEOUT_MS` | `60000` | no | Question timeout; expired = reject. |
| `DB_PATH` | `~/.local/share/wa-bridge/bridge.sqlite3` | no | SQLite database (ALWAYS rules, chats, owners, admins, bot mode, audit). |
| `RATE_LIMIT_PER_MIN` | `10` | no | Owner messages/min; excess ignored with a warning. |
| `LOG_LEVEL` | `info` | no | Log level. |
| `BRIDGE_WEBHOOK_TOKEN` | empty | recommended | If set, requires the `X-Bridge-Token` header on the webhook (set `WHATSAPP_HOOK_CUSTOM_HEADERS` in WAHA). |
| `QR_LIVE_PORT` | `8933` | no | Live QR page port (always binds `127.0.0.1`). |
| `WAHA_WEBHOOK_PORT` | `8932` | no | Bridge HTTP server port that receives the WAHA webhook (binds `127.0.0.1`). |

> **Note:** the bot mode (`restrito`/`autonomo`) and per-chat levels are **not** configured via env — they live in SQLite (`bot_config` table / `chats.access` column). Env vars are unchanged.

## Usage

### CLI (`wa-bridge`)

```bash
wa-bridge login        # serves http://127.0.0.1:8933/ with the live QR and waits for connection
wa-bridge status       # WAHA and OpenCode status
wa-bridge permissions list            # lists ALWAYS rules
wa-bridge permissions revoke <pattern> # revokes ALWAYS rules matching the pattern (simple glob)
```

### WhatsApp commands

**Administration (owner only, in the auto-chat / "message yourself"):**

```
/help                          lists commands
/status                        general status
/owners                        lists owners
/add-owner <jid|number>        adds an owner
/remove-owner <jid|number>     removes an owner
/chats                         registered chats, with the agent assigned to each
/add-chat <number> [name]      registers a chat (access defaults to "chat"; use /chat allow to promote)
/remove-chat <number|name>     removes a chat
/groups                        WhatsApp groups
/add-group <name>              registers a group as a target chat
/remove-group <name>           removes a group
/permissions                   lists ALWAYS rules
/revoke [pattern]              revokes an ALWAYS rule
/reload                        reloads the chat's session (fresh context)
/reset                         resets ALL bridge sessions (owner self-chat ONLY)
/blacklist                     lists blacklisted LIDs (with contact name when known)
/blacklist-add <num|jid> [name]      adds a LID to the blacklist manually
/blacklist-remove <num|jid|name>     removes from the blacklist (number, JID or name)
/agents                        lists assignable agents (numbered; shows default and this chat's agent)
/assign <id|name> [chat|name]  assigns an agent to a chat (recreates the chat's session)
```

**Mode/chat configuration (owner in the auto-chat; admins from their own chat):**

```
/chat status                                  current mode + summary
/chat allow <num|name> [conversar|completo]   authorizes a chat (default: conversar)
/chat deny <num|name>                         revokes authorization
/chat list                                    lists authorized chats
/mode autonomo|restrito                       switches the bot mode
/admin allow|deny <num> / admin list          manages admins (owner only, auto-chat)
```

### Multi-agent (Padmé default, Eduarda for the owner)

Every chat is served by an **agent**:

- **Padmé** is the **default** agent for all chats — personal assistant with per-contact memory (`~/MemoryPalace/Salas/WhatsApp/<contact>.md`).
- **Eduarda** is the **fixed** agent of the owner's self-chat (cannot be reassigned).

Commands (owner only): `/agents` lists the assignable agents (numbered — the number shown is exactly the one `/assign` accepts); `/assign <id|name> [chat|name]` assigns an agent to a chat. Changing the agent **recreates the chat's session** (no cross-persona history). The routing is persisted in SQLite (`chat_agents` table) and survives restarts.

Reply prefixes follow the agent: `*Padmé :*` / `*Eduarda :*` (single source: the routing + display map in `src/agents.ts`). The anti-echo filter recognizes every valid agent prefix, but only for `fromMe` messages — a real contact quoting a prefix is never dropped.

### Access levels

- Chats registered via `/add-chat` (and auto-registered LIDs) are born with access **`chat`** (limited — tools ask nothing, everything is denied). Promote with `/chat allow <num|name> completo`.
- Already-registered chats keep their level on re-add (upsert preserves it). The legacy target group and the owner self-chat are always `full`.
- Changing a level requires `/reload` (or it applies on the next session).

### Deployment / restart (production)

Production runs `dist/` via the systemd user service **`wa-bridge.service`** (`.env` loaded by `scripts/start-bridge.sh`; `Restart=on-failure`):

```bash
cd ~/Code/opencode-waha-connect && npm run build   # rebuild dist/
systemctl --user restart wa-bridge.service
journalctl --user -u wa-bridge.service -n 20       # look for "bridge UP"
```

### Real-world example

WhatsApp sequence, from zero to autonomous mode with a known contact executing:

```
You (auto-chat):   /mode
Bot:               modo atual: restrito
You (auto-chat):   /chat allow 5511999999999999 completo
Bot:               chat 5511999999999999 autorizado — nível: completo
You (auto-chat):   /chat list
Bot:               5511999999999999 — completo
You (auto-chat):   /mode autonomo
Bot:               modo alterado para: autonomo
Contact 5511...:   hi, can you run the tests?
Bot:               🔐 OpenCode quer executar `shell`: `npm test`
                   Responda SIM / NÃO / SEMPRE (60s)
You (auto-chat):   SIM
Bot:               ✅ aprovado — 42 tests passed
```

A **stranger** messaging the bot in `autonomo` mode enters with the `conversar` level — they can chat but **never** trigger a permission question (their session is born with permissions denied).

### Approval in the chat (`full` level)

When the agent asks for permission, something like this arrives:

> 🔐 **OpenCode** quer executar `shell`: `rm -rf ./build`
> Responda SIM / NÃO / SEMPRE (60s)

- **SIM** → approves only this time.
- **SEMPRE** → stores the rule in SQLite (e.g. `[shell] rm -rf ./build`); identical future asks are auto-approved. Revoke with `/revoke <pattern>`.
- **NÃO** (or silence until the timeout) → rejects.

## Media

The bridge accepts media sent via WhatsApp and delivers it to OpenCode as
**a file on disk + a textual instruction in the prompt** (server 2.4.4 only
accepts `{text}` in POST /prompt — details in `docs/architecture.md`).

**Supported types:** `image/*`, `audio/*`, `video/*` and `application/pdf`.
Other mimetypes get a message explaining the accepted types.

**How it works:**
1. A media message goes through the SAME rules as always (owner/chat-only,
   `PERMISSION_MODE`, dedupe, rate limit) — media never skips permissions.
2. The bridge downloads the file via WAHA (`GET /api/files`) and writes it to
   `MEDIA_TMP_DIR` (default: `tmp/` next to `DB_PATH`).
3. Video: the bridge extracts up to `MEDIA_VIDEO_FRAMES` keyframes with ffmpeg
   (ffmpeg must be on PATH; otherwise a clear error message).
4. The prompt gets a textual addendum with the file path(s) and mimetype —
   the OpenCode agent reads from disk.
5. After the cycle (reply, timeout or error), the files are deleted.

**Limits and envs:** `MEDIA_MAX_MB` (default 20; over the limit → limit
message), `MEDIA_TMP_DIR`, `PROMPT_MEDIA_TIMEOUT_MS` (default 240000),
`MEDIA_VIDEO_FRAMES` (default 3).

**Local audio transcription (optional, whisper.cpp):**
audio can be transcribed locally with [whisper.cpp](https://github.com/ggml-org/whisper.cpp) — no
external API (audio content never leaves the machine). Pipeline:
download → `ffmpeg -ar 16000 -ac 1` → `whisper-cli` → text enters the prompt
as `[Áudio recebido, transcrição: "..."]`. If transcription fails, the
agent is explicitly instructed to say it couldn't listen (never silence).
Off by default (`WHISPER_ENABLED=0`).

Requirements:
- a compiled `whisper-cli` binary (tested with v1.9.x);
- a downloaded `.ggml` model (recommended: `ggml-small-q5_1.bin`, ~182 MB —
  good quality/speed balance for PT-BR);
- ffmpeg on PATH.

Envs: `WHISPER_ENABLED` (default `0`; `1`/`true` enables), `WHISPER_BIN`
(`whisper-cli` path), `WHISPER_MODEL` (`.ggml` path),
`WHISPER_TIMEOUT_MS` (default 120000), `WHISPER_LANGUAGE` (default `pt`).
Example: `WHISPER_ENABLED=1 WHISPER_BIN=~/Code/whisper.cpp/build/bin/whisper-cli
WHISPER_MODEL=~/.local/share/wa-bridge/models/ggml-small-q5_1.bin`.

**Known limitations:**
- Audio without whisper: the bridge sends the file and instructs the agent to
  transcribe it IF it has that capability; no guaranteed transcription on that path.
- Video: frames are keyframes in order of appearance, without exact per-frame
  timestamps; very short videos may produce 1 frame.
- Any failure (download, size, type, ffmpeg) answers with an explicit message
  in the chat — the bridge never goes silent.

## ⚠️ Security — read before using

- **Fail-closed by design**: no answer within the timeout and the permission is **rejected**. That's what guarantees a WhatsApp outage never becomes "approve everything".
- **`PERMISSION_MODE=allow` turns off ALL human approval.** Use only in disposable environments.
- **Generic ALWAYS rules auto-approve everything.** A rule like `bash *` (or very broad patterns) removes the human link. Prefer specific patterns and review with `/permissions`.
- **The agent's ruleset in OpenCode is the real security link.** The bridge is an approval-convenience layer — what defines what asks for permission is the agent/server config. Don't treat the bridge as a sandbox.
- **`autonomo` mode opens the bot to ANY contact.** Prefer `restrito` as the default and the `conversar` level for strangers. See [SECURITY.md](SECURITY.md).
- By default everything binds to `127.0.0.1`. Don't expose the bridge webhook, the QR page or WAHA to the network. See [SECURITY.md](SECURITY.md).

## Known limitations

- **Automation/scheduler:** when the agent is triggered by automation (scheduler/cron, outside the bridge's prompt→reply cycle), the raw prompt is delivered **without parts/attachments** — the bridge can't forward attachments on that path (open issue).
- **`/chats` requires the WAHA store:** the WAHA `/chats` endpoint only works with the **store configured**; the `GROUP_NAME` → JID resolution done at boot depends on it. Without the store, set `GROUP_JID` manually.
- **New level only applies with `/reload`:** changing the level of an already-authorized chat requires `/reload` — a reused session is immune to the change.
- **Unofficial WhatsApp:** WAHA (NOWEB mode) uses the WhatsApp web protocol **unofficially** — there is a real risk of **number ban**. Use a dedicated number and run everything locally (WAHA, bridge and `opencode serve` on `127.0.0.1`).

## Documentation

- [docs/architecture.md](docs/architecture.md) — technical contracts (env, types, WAHA and OpenCode HTTP, group rules).
- [SECURITY.md](SECURITY.md) — threat model and how to report vulnerabilities.
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to contribute.

## License

[MIT](LICENSE) — © 2026 Vicente
