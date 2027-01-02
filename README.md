# vesper-agent

Telegram group-chat bot (with optional Telegram Guest Mode for private and non-member chats) built with [grammY](https://grammy.dev/), [`@openrouter/agent`](https://github.com/OpenRouterTeam/typescript-agent), and [Bun](https://bun.sh/).

## Group-Chat Behavior & Privacy Mode

`vesper-agent` only operates in Telegram **groups and supergroups** (direct messages and channel posts are ignored):

- Every group message (`text` and `caption`) and edit (`edited_message`) is appended to an append-only SQLite thread store (`chat_threads` + `chat_events`).
- Passive messages are stored silently without calling the model.
- The bot replies only when mentioned (`@bot_username`, `text_mention`, or `/cmd@bot_username`) or directly replied to in the group/topic.
- **Access Control:** Optional runtime group allowlist (`allowedChatIds`), global user allowlist (`allowedUserIds`), and per-group access rules (`chatAccessRules`). When `allowedChatIds` is non-empty, the bot only ingests and replies in listed groups (empty allows all groups). Inside each allowed group, per-group rules choose one of three modes: **All Users** (anyone in that group can trigger replies, overriding global `allowedUserIds`), **Global Users Only** (default — follows global `allowedUserIds`, or allows everyone when empty), or **Global + Selected Users** (allows verified users in global `allowedUserIds` or that group's selected list). All messages and edits in allowed groups still enter chat context; anonymous admins and channel posts never match user allowlists, and private `/admin` and `/start` access for `ADMIN_OWNER_ID` is never restricted.
- **Automatic Group & Privacy Configuration:** On startup, the bot checks `getMe()` and declaratively calls Telegram's `setMySettings` to set `can_join_groups: true` and `can_read_all_group_messages: true` (disabling Privacy Mode). Per Telegram's rules, groups that already contained the bot before Privacy Mode was disabled still require removing and re-adding the bot (or granting it group admin rights) to receive unmentioned messages.

## Telegram Guest Mode (Optional)

When `guestModeEnabled` is turned on in the Admin Mini App (**Group & Diagnostics**), the bot can also answer Telegram `guest_message` updates when mentioned or replied to in 1-on-1 private DMs or groups it is not a member of:

- **Telegram API & Fragment Username Requirement:** Enabling `supports_guest_queries` through Telegram's `setMySettings` API requires a collectible [Fragment](https://fragment.com/) username assigned to the bot (`BOT_GUESTCHAT_FRAGMENT_USERNAME_REQUIRED`). Sync failures are logged cleanly without blocking startup or group settings, and surfaced in Admin Diagnostics.
- **Isolated Memory & Compaction:** Guest chats are stored in isolated SQLite threads (`guest:dm:<lowUserId>:<highUserId>` for private DMs and `guest:group:<chatId>[:<topicId>]` for non-member groups/forums) with the same semantic compaction pipeline (`tg:compact:guest:<mode>`). Guest participants do not leak into regular group user pickers, and proactive triggers never run on guest threads.
- **Access Control:** Only the global `allowedUserIds` allowlist applies in Guest Mode (`allowedChatIds` and per-group `chatAccessRules` are ignored). When `allowedUserIds` is non-empty, only verified human senders in that list can trigger replies — including when another participant replies to a guest bot message.
- **Single-Message Guest Delivery:** Each `guest_message` is acknowledged immediately with `answerGuestQuery` (placeholder `"…"`), then edited in place via `editMessageText` (`inline_message_id`) with Telegram Rich Message formatting and automatic plain-text fallback — using zero member-only Telegram APIs.
- **Stateless Tools Only:** Guest turns keep stateless tools (`openrouter:web_search`, `openrouter:web_fetch`, `get_current_time`, and configured MCP tools) while disabling chat-scoped reminder tools (`schedule_reminder`, `list_reminders`, `cancel_reminder`).

## Prompt-Cache Architecture

- Thread history is stored in SQLite (`WAL` mode) as immutable canonical `content` lines (`Name: text`, `Name (reply to ...): text`, `Name (edited): text`) plus an `is_trigger` flag so past prompt items stay byte-identical across turns and restarts.
- Consecutive user events are coalesced into a single `user` message alternating with `assistant` replies; when the coalesced turn ends with triggering event(s), prior passive lines are grouped under `[Background group chat]` and the triggering message (or album) under `[Triggering message]` without mutating stored `content`.
- Context growth uses **three-resolution hierarchical semantic compaction** (`chat_compactions` + batch epoch rotation):
  - **Tier 2 — Coarse Long-Term Archive:** high-level background of distant history (enduring facts, participants, settled decisions).
  - **Tier 1 — Detailed Recent Episodes:** immutable chronological summaries of recently evicted raw batches, never re-summarized while in Tier 1.
  - **Tier 0 — Verbatim Recent Tail:** untouched raw events from `start_seq` onward.
- When prompt size exceeds `MAX_CONTEXT_CHARS`, evicted raw events are summarized into Tier 1 episodes and `start_seq` jumps in one batch; when active summaries exceed budget, oldest Tier 1 episodes (plus any existing Tier 2 archive) fold into an updated Tier 2 archive. Each commit increments the epoch and rotates `promptCacheKey` (`tg:<threadKey>:e<epoch>`), while keeping `sessionId` (`tg:<threadKey>`) sticky for provider prompt-cache hits.

## Setup

1. Install dependencies:

```bash
bun install
```

2. Create a `.env` file from the example and set your Telegram token from [@BotFather](https://t.me/BotFather) and your [OpenRouter](https://openrouter.ai/) API key:

```bash
cp .env.example .env
```

Optional environment variables:

- `OPENROUTER_MODEL` — override the default model (`deepseek/deepseek-v4.1-flash`)
- `OPENROUTER_COMPACTION_MODEL` — override the model used for semantic compaction summaries (defaults to `OPENROUTER_MODEL`)
- `DATABASE_PATH` — SQLite file path (default `./data/vesper.sqlite`, `/data/vesper.sqlite` in Docker)
- `MAX_CONTEXT_CHARS` — prompt character budget before compaction triggers (default `120000`)
- `LOG_FORMAT` — `json` or `pretty` (defaults to `json` when `NODE_ENV=production`, `pretty` otherwise)
- `ADMIN_HOST` / `HOST` — HTTP bind address for `/health` and the optional admin panel (default `127.0.0.1`, `0.0.0.0` in Docker)
- `ADMIN_PORT` / `PORT` — HTTP port (default `8787`)
- `KARMA_SIDECAR_URL` — optional URL of the local [`slopworks/chat-karma`](https://huggingface.co/slopworks/chat-karma) CPU ONNX sidecar (e.g. `http://chat-karma:8789`, enabled via `docker compose --profile karma up -d`)
- `KARMA_EVALUATOR_MODE` — `hybrid` (default when `KARMA_SIDECAR_URL` is set: fast local CPU gate skips benign turns and escalates suspicious turns to OpenRouter Decisions API with automatic fallback), `local` (100% CPU, zero OpenRouter calls), or `remote` (OpenRouter Decisions API only)
- `KARMA_GATE_THRESHOLD` — integer `1..99` (default `25`, i.e. `0.25`) controlling the escalation threshold in `hybrid` mode
- `KARMA_SIDECAR_TIMEOUT_MS` — HTTP timeout in ms for sidecar requests (default `5000`)
- `ASR_SIDECAR_URL` — optional URL of the local `voice-asr` CPU sidecar (e.g. `http://voice-asr:8790`, enabled via `docker compose --profile asr up -d`; add `voice-asr` to `NO_PROXY` when `HTTP_PROXY`/`HTTPS_PROXY` is set)
- `ASR_MODE` — `local` (default when `ASR_SIDECAR_URL` is set: 100% CPU with no OpenRouter fallback, requires `ASR_SIDECAR_URL`, and eagerly transcribes voice notes and video notes on arrival without passive lookback or per-trigger count limits) or `remote` (OpenRouter only, lazy on-demand transcription)
- `ASR_SIDECAR_TIMEOUT_MS` — HTTP timeout in ms for ASR sidecar requests (default `30000`)
- `ASR_MODEL_PACKS` — comma-separated model packs loaded by the `voice-asr` sidecar (default `en-ru-uk`)
- `ASR_CPU_THREADS` — CPU thread limit for the `voice-asr` sidecar (default `2`)

### Telegram Mini App Admin Panel (Optional)

You can enable an owner-only web admin panel that opens inside Telegram's built-in Mini App browser:

- `ADMIN_OWNER_ID` — Telegram numeric user ID of the sole bot owner (set once via env, immutable at runtime)
- `ADMIN_WEBAPP_URL` — public `https://` URL pointing to the admin server (via reverse proxy, Cloudflare Tunnel, Tailscale Funnel, etc.)
- `ADMIN_HOST` — local bind address (default `127.0.0.1`)
- `ADMIN_PORT` — local HTTP port (default `8787`)

Both `ADMIN_OWNER_ID` and `ADMIN_WEBAPP_URL` must be set together to enable the panel. When enabled:

- The owner can open the panel from a private chat with the bot via `/admin` (or `/start`) or the owner-scoped **Admin** chat menu button.
- Every API request verifies Telegram's signed `initData` (HMAC-SHA256 with `TELEGRAM_BOT_TOKEN`) and strictly restricts access to `ADMIN_OWNER_ID`.
- Runtime overrides (model, compaction model, custom instructions, reply pause switch, combined group and user allowlists, context/compaction budgets, media & album limits) are stored in SQLite (`bot_settings`) and take effect immediately without restarting the bot.

3. Start the bot:

```bash
bun run dev
```

## Production Deployment

### Container & CD Pipeline

Every push to `main` runs the full `bun run check` gate and publishes a `linux/amd64` container image to GitHub Container Registry:

- `ghcr.io/slopworks-org/vesper-agent:latest`
- `ghcr.io/slopworks-org/vesper-agent:sha-<full-sha>` and `:<short-sha>`

Run with Docker Compose (using the published image or a local build) and a persistent SQLite volume at `/data`:

```bash
cp .env.example .env   # set TELEGRAM_BOT_TOKEN and OPENROUTER_API_KEY
docker compose up -d
```

To build locally instead of pulling from GHCR, run `docker compose up -d --build`.

### HTTPS Exposure for the Admin Mini App

Telegram Mini Apps require a public `https://` origin. `docker-compose.yml` binds the HTTP server to `127.0.0.1:${ADMIN_PORT:-8787}` on the host so an external reverse proxy (Caddy, Nginx, Traefik, Cloudflare Tunnel, or Tailscale Funnel) terminates TLS and forwards traffic to the container:

- Set `ADMIN_OWNER_ID` and `ADMIN_WEBAPP_URL` (for example `https://vesper.example.com` or `https://bot.example.com/vesper`) in `.env`.
- Forward requests to `http://127.0.0.1:8787` (or to container port `8787` on a shared Docker network). Subpath URLs in `ADMIN_WEBAPP_URL` are handled natively with canonical trailing-slash redirects.
- Keep `/health` available to your orchestrator/proxy liveness checks; all `/api/*` routes remain gated by HMAC-verified Telegram `initData` restricted to `ADMIN_OWNER_ID`.

### Operations

- **Health checks:** `GET /health` is always enabled (even without the admin panel) and verifies SQLite connectivity. It returns `200 {"ok":true}` while healthy and `503 {"ok":false}` during shutdown or if the database is unavailable. The `Dockerfile` includes a built-in `HEALTHCHECK` against this endpoint.
- **Structured logging:** Set `LOG_FORMAT=json` (default in Docker via `NODE_ENV=production`) for JSON-line logs on stdout (`info`/`debug`) and stderr (`warn`/`error`), or `LOG_FORMAT=pretty` for local development. Startup logs include the built `GIT_COMMIT` when available.
- **Graceful shutdown:** On `SIGINT` or `SIGTERM`, `/health` flips to `503`, polling stops, buffered media albums and in-flight thread tasks drain, the HTTP server stops, and SQLite closes cleanly. `docker-compose.yml` sets `stop_grace_period: 30s` and `restart: unless-stopped`.
- **Online SQLite backups:** Because the database runs in `WAL` mode, avoid raw file copies while live. Run the built-in backup command, which uses SQLite `VACUUM INTO` and verifies the snapshot with `PRAGMA integrity_check`:

  ```bash
  docker compose exec vesper-agent vesper-agent db:backup
  # or specify a target path:
  docker compose exec vesper-agent vesper-agent db:backup /data/backups/vesper-manual.sqlite
  ```

  To restore, stop the container, replace `/data/vesper.sqlite` (removing any stale `-wal`/`-shm` sidecars), and start the container again. Schedule periodic backups with host `cron` or a systemd timer and retain backups off-host.

### Long Polling vs. Webhook Mode

Production deployments use **long polling** (`drop_pending_updates: false`):

- `vesper-agent` is a single-instance service backed by embedded SQLite, so horizontal multi-replica webhook fan-out does not apply.
- Long polling requires no public inbound port for Telegram updates (only the optional admin Mini App needs HTTPS ingress), works behind NAT/homelab setups, reconnects automatically via grammY, and avoids dropping updates during reverse-proxy restarts or TLS renewals.
- Keeping `drop_pending_updates: false` ensures group messages sent during brief container redeploys are still captured into thread history.

## Scripts

- `bun run start` — run the bot
- `bun run dev` — run the bot in watch mode
- `bun run build [--outfile <path>]` — compile the bot (with embedded Admin Mini App assets) into a standalone Bun 1.5 AOT executable (default `dist/vesper-agent`)
- `bun run admin:demo` — start the admin Mini App locally with seeded demo data (supports `?theme=light|dark` and `?screen=home|model|context|threads|thread-detail|...` for UI previews and screenshots)
- `bun run db:backup [output-path]` — create and integrity-check an online SQLite backup snapshot via `VACUUM INTO`
- `bun run check` — run typecheck, lint, format check, unused-code check, and unit tests
- `bun run e2e:auth` — authorize a dedicated Telegram test user and save local E2E credentials to `~/.config/vesper-agent/e2e.env`
- `bun run test:e2e` — run live end-to-end tests against real Telegram and OpenRouter (if `TELEGRAM_TEST_CHAT_ID` is unset, automatically finds or creates a dedicated `Vesper E2E (@<bot_username>)` group with the bot and saves `TELEGRAM_TEST_CHAT_ID` to `~/.config/vesper-agent/e2e.env`)
- `bun run e2e:chat [--external] [--chat <id>] "<message 1>" ...` — send real message(s) through Telegram to a group chat (auto-provisions/reuses the E2E group when `--chat` and `TELEGRAM_TEST_CHAT_ID` are unset) and print bot replies

## Roadmap

Planned milestones and tracked work live in [GitHub Milestones](https://github.com/slopworks-org/vesper-agent/milestones).

## License

[AGPL-3.0-or-later](LICENSE)
