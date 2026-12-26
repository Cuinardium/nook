# nook

Nook is a personal bookkeeping assistant on Telegram, built with the [eve](https://eve.dev/docs) agent framework. You message it in Spanish (rioplatense); it records your purchases, income, and gains as hledger transactions in your own ledger repo, one approved entry = one commit + push.

## How it works

- **Channel**: Telegram (`agent/channels/telegram.ts`). Confirmations use inline Approve/Reject buttons via eve's human-in-the-loop rendering.
- **Model**: OpenCode Go models through an OpenAI-compatible endpoint (`agent/agent.ts`).
- **Sandbox**: each turn runs in a Docker sandbox with the user's ledger repo cloned at `/workspace/ledger` and `hledger` available.
- **Approval flow**: the assistant drafts the full transaction in chat first and commits locally with git; `push` (`agent/tools/push.ts`) is gated by `approval: { request: always(), prompt }` and rebases + pushes via the user's forge token. `pull` (`agent/tools/pull.ts`) fetches + rebases without pushing. Both verify `origin` still points at the user's repo before touching the network.
- **Prices**: `update_prices` (`agent/tools/update_prices.ts`) refreshes commodity prices before valuing positions in ARS.
- **Attachments**: Telegram photos, screenshots and PDFs up to 10 MB are accepted and read natively by the model (verified against OpenCode Go for JPEG and PDF, including scanned ones). They cover receipts and multi-row extracts such as homebanking movements or broker (ALyC) operations; each movement becomes its own hledger entry.
- **Ualá (MCP)**: conexión MCP de solo lectura por usuario (`agent/connections/uala.ts`) con alta manual por CLI (`scripts/uala.ts`), tokens cifrados en `nook.db` y refresco automático. Un schedule cada 15 minutos (`agent/schedules/uala-sync.ts`) detecta movimientos nuevos de caja de ahorro ARS/USD y tarjeta, y le pide al agente que proponga los asientos sin commitear.
- **Hooks**: `agent/hooks/audit.ts` writes the activity trail to stdout; `agent/hooks/owner.ts` captures the session owner.
- **Skill**: `agent/skills/hledger-entry` holds the journal-writing conventions.
- **Users**: allowlisted principals map Telegram IDs to ledger repos (`NOOK_USERS`), managed with `node scripts/users.ts list|add|remove`.
- **Identity**: the eve principal is eve's own Telegram identity (`telegram:<userId>`, from `defaultTelegramAuth`), the same one eve gives approval-button presses. The registry user (`cuini`, …) is resolved from it in `agent/lib/caller.ts`; it is never stamped over the principal, because a person whose text and buttons are two principals deadlocks on a pending approval. Audit rows still log `principalId` as the registry user.

## Ualá (MCP)

La integración con Ualá es de **solo lectura** y se autoriza una vez por usuario,
fuera de Telegram. Requiere `NOOK_TOKEN_KEY` (32 bytes en base64, base64url o
hex) para cifrar los tokens en `nook.db`:

```sh
openssl rand -base64 32   # valor para NOOK_TOKEN_KEY en el .env del host
```

Alta para un usuario ya registrado en nook (usar el mismo `NOOK_DB_PATH` del
servidor):

```sh
NOOK_DB_PATH=/data/nook.db NOOK_TOKEN_KEY=... \
  node scripts/uala.ts authorize --principal cuini --manual
```

`--manual` imprime la URL de Ualá: abrila en cualquier navegador, iniciá sesión
con email/contraseña/OTP (esos datos van solo en la página de Ualá), aprobá la
conexión desde la app si lo pide, y cuando el navegador redirija a
`http://127.0.0.1:.../callback` (aunque no cargue) pegá la URL completa de la
barra de direcciones en la terminal. Sin `--manual` el CLI levanta un callback
local en `--port` (8787 por defecto), útil si el navegador corre en la misma
máquina o si se publica el puerto con `tailscale serve`.

Comandos útiles:

```sh
node scripts/uala.ts status --principal cuini   # estado, vencimiento y sync
node scripts/uala.ts poll --principal cuini     # detecta nuevos sin marcarlos vistos
node scripts/uala.ts revoke --principal cuini   # revoca y borra los tokens locales
```

Si el refresh falla o la conexión se revoca desde la app, la conexión queda
marcada para reconectar y la próxima consulta pide correr `authorize` de nuevo.
El schedule `agent/schedules/uala-sync.ts` corre cada 15 minutos con `eve start`:
el primer poll de cada fuente guarda una línea base sin notificar; los
movimientos nuevos (caja de ahorro ARS/USD y tarjeta de crédito) se mandan al
chat privado del dueño para que nook escriba las entradas en el journal **sin
commitear**. En cada transacción originada en Ualá se agrega el tag
`; uala-id: <id>` para evitar duplicados.

También se puede disparar el schedule en desarrollo:

```sh
curl -X POST http://localhost:2000/eve/v1/dev/schedules/uala-sync
```

Los estados y tokens viven en `nook.db`, por lo que sobreviven a los deploys
que borran sesiones; no se guardan en el sandbox ni se loguean.

### Observabilidad de la conexión Ualá

El flujo de tokens emite logs JSON por stdout (`agent/lib/uala.ts` y
`agent/schedules/uala-sync.ts`), sin tokens ni secretos:

- `uala.sync.started` / `uala.sync.user_polled` / `uala.sync.finished`: cada corrida del cron, cuántos usuarios activos hay, duración y movimientos detectados.
- `uala.sync.failed`: falló el poll de un usuario; `errorName` distingue `UalaReauthRequiredError` de un error transitorio.
- `uala.token_refresh_attempt` / `uala.token_refreshed`: inicio y resultado del refresh, con `msUntilExpiry`, `attempt` y `expiresAt`.
- `uala.token_refresh_failed`: fallo transitorio (red, metadata, HTTP 5xx) sin marcar reauth.
- `uala.token_refresh_stale_rotation`: otro proceso ya había rotado el refresh token; se usó el token nuevo.
- `uala.token_refresh_rejected` / `uala.reauth_required`: Ualá rechazó el refresh (400/401/403) y la conexión quedó marcada para reconectar; incluye `status`, `oauthError` y `oauthErrorDescription`.
- `uala.refresh_lock_contended` / `uala.refresh_lock_acquired` / `uala.refresh_lock_timeout`: contención entre procesos alrededor del refresh.
- `uala.mcp_unauthorized` / `uala.mcp_retry_succeeded` / `uala.mcp_token_rejected_without_reauth`: 401 del MCP, refresco y reintento.

Para revisar en el host:

```sh
docker logs nook-nook-1 --since 24h 2>&1 | grep -a '^{' \
  | jq -c 'select(.event | startswith("uala.")) | {ts, level, event, principalId, status, oauthError, msUntilExpiry, durationMs, errorName}'
```

## Logs

`agent/hooks/audit.ts` writes one JSON object per line to stdout. Every line
carries `ts`, `level`, `event`, `eventId`, `sessionId`, and `principalId` (null
when the session has no authenticated principal). `eventId` is the event's
position on the session stream, `<line>.<index>`; it is stable and ordered but
no longer a framework event id, which session-events v27 does not have.

| `event` | What it records |
| --- | --- |
| `session.started` / `sandbox.ready` | session principal and the ledger commit the sandbox opened (`headSha`, `headSubject`, `journals`) |
| `message.received` / `message.settled` | who wrote, on which channel, the message size (no text), and how the delivery ended |
| `tool.requested` / `tool.result` | every tool call: compact input, `status` (the call's outcome), duration, exit code and output shape |
| `subagent.*` / `remote_agent.*` / `skill.*` / `control.*` | delegated work, remote agents, skill loads, and task-control calls |
| `input.requested` / `input.resolved` / `approval.settled` | questions, sign-ins, and who approved a push |
| `step.completed` / `step.failed` / `step.retried` | one row per model run: finish reason, attempts, duration, failure |
| `usage` | tokens and cost per model run, from `usage.recorded` |
| `context.settled` | compaction outcome |
| `turn.completed` / `turn.failed` / `turn.cancelled` | turn duration and failure, keyed on the turn's `outcome` |
| `ledger.push` / `ledger.pull` / `ledger.prices` | domain outcome of the three network/pricing tools |
| `session.failed` / `session.completed` | terminal session outcome |

Tool arguments are truncated and secret-looking values are redacted. Tool
outputs are reduced to shape, byte counts, and exit codes: journal text and
stdout never land in the logs. The `ledger.*` rows add the domain outcome.

On the host:

```sh
# Every tool call of the last day, with its compact input.
docker logs nook-nook-1 --since 24h 2>&1 | grep -a '^{' \
  | jq -c 'select(.event == "tool.requested") | {principalId, toolName, input}'

# How a single session spent its time.
docker logs nook-nook-1 --since 24h 2>&1 | grep -a '^{' \
  | jq -c 'select(.sessionId == "wrun_...") | {ts, event, toolName, ms, status}'
```

The `grep` drops the multi-line harness errors that share the stream; without it
`jq` stops at the first one.

### Unknown senders

A message the channel drops never opens a session, so the audit trail has no
row for it. The channel emits its own `message.rejected` warning instead, with
the sender's Telegram id, username and name:

```sh
# Who tried to reach the bot without being registered.
docker logs nook-nook-1 --since 24h 2>&1 | grep -a '^{' \
  | jq -c 'select(.event == "message.rejected") | {ts, reason, telegramUserId, telegramUsername, chatType}'
```

That is the id `scripts/users.ts add --telegram-id` expects. A `reason` of
`not-allowlisted` means the user is unknown; `not-private-chat` means the
message came from a group, where nook does not answer.

Docker's default `json-file` driver does not rotate. Bound it in `compose.yaml`:

```yaml
services:
  nook:
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "5"
```

## Getting started

```sh
npm install
cp .env.example .env   # fill in model + Telegram + forge credentials
npm run dev            # eve dev server
```

Lint and typecheck:

```sh
npm run lint
npm run typecheck
```

Evals live in `evals/`. The attachment eval stages a file in the session
sandbox, so it needs a target where the session principal is registered in the
user registry — the local eval server runs as `local-dev`, which nook refuses by
design. It stays skipped unless you opt in, pointing at a provisioned target:

```sh
NOOK_EVAL_ATTACHMENTS=1 npx eve eval --tag attachments --url https://nook.example.com
```

## Deployment

Nook is self-hosted, and the build runs on the same host that serves it. `eve
build` needs a Docker daemon to prepare the sandbox template image, and the
prepared manifest only points at that daemon's local image, so build and runtime
must share the daemon. The host needs Node 24 — `eve build` exits with
`eve requires Node.js >=24` on anything older, so check `node -v` first — plus
the Docker CLI and daemon, and network access (the sandbox `prepare` runs
`apt-get`).

Nook runs on the rootless Docker daemon of the host user `nook`. Everything
below runs as that user: `ssh nook` from the host (`/home/nook/nook` holds the
compose file and `.env`, `src/` the clone). From another account, prefix
Docker commands with `--context nook`.

Every deploy wipes all sessions (step 3). Before deploying, have each user push
their ledger from the bot: the working clone lives in the session's sandbox, so
the wipe takes uncommitted edits and unpushed commits with it.

```sh
ssh nook
cd ~/nook/src

# 1. Build the new version.
git pull
npm ci
npx eve build          # prepares the sandbox template in the nook daemon
docker build -t nook . # packages .output into the app image
cd ..

# 2. Stop the bot.
docker compose down

# 3. Nuke all sessions: back them up, then wipe the session store and the
#    session sandboxes. Sandbox containers are labelled eve.sandbox=1, so
#    this touches only eve's own containers.
docker run --rm -v nook_workflows:/sessions -v ~/nook/backups:/out alpine \
  tar czf "/out/nook-workflows-$(date +%Y%m%d-%H%M%S).tgz" -C /sessions .
docker run --rm -v nook_workflows:/sessions alpine \
  find /sessions -mindepth 1 -delete
docker ps -aq --filter label=eve.sandbox=1 | xargs -r docker rm -f

# 4. Start it, then smoke-test a conversation from Telegram.
docker compose up -d
```

Wiping every session clears whatever a session got stuck on: a pending
approval whose buttons no longer settle it, a session tied to an older
deployment's identity or eve version, a sandbox whose clone diverged. The next
Telegram message starts a fresh session with a clean clone and a clean context.
The user registry lives on its own volume (`/data/nook.db`) and is untouched.

### Upgrading eve

An eve upgrade is a normal deploy: the session wipe in step 3 is what makes it
safe. Push every ledger first.

`eve build` leaves the template in the daemon, so `eve start` finds it with no
artifact transport, and later builds reuse it unless the sandbox definition, the
skill files, or the generated Dockerfile change. The container needs the host
socket and two persistent volumes:

```yaml
services:
  nook:
    image: nook:latest
    restart: unless-stopped
    env_file: .env
    volumes:
      - nook_state:/app/.eve
      # Sessions live here. A mount at /app/.eve alone leaves them on an
      # anonymous volume that `docker compose down -v` deletes silently.
      - nook_workflows:/app/.eve/.workflow-data
      - /var/run/docker.sock:/var/run/docker.sock

volumes:
  nook_state:
  nook_workflows:
    name: nook_workflows
```

Or without compose:

```sh
docker run -d --name nook -p 3000:3000 \
  --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
  --mount type=volume,source=nook_state,target=/app/.eve \
  --mount type=volume,source=nook_workflows,target=/app/.eve/.workflow-data \
  --env-file .env nook
```

Both mounts matter: `/app/.eve/.workflow-data` holds the sessions and
`/app/.eve` holds the sandbox cache. Restarts keep them; a deploy wipes the
sessions on purpose (step 3), and an **eve upgrade could not keep them anyway**. A run belongs to the eve version that created it, so
the next message retires the old session and starts a fresh one, and that
conversation's history is gone. Since eve 0.83 the retirement is automatic, and a
session whose recorded sandbox no longer matches the prepared template starts a
fresh sandbox instead of failing every tool call until the session times out.

On eve 1.0 a session from 0.69–0.83 moves to the new deployment on its next
message instead of starting over: eve compacts the earlier conversation into a
summary and resets remembered approvals and usage limits. Checkpoints go to v19,
so an older deployment refuses to take a session back. nook does not rely on
that migration — every deploy wipes the volume, which makes the rollback a wipe
and redeploy too. **Push the ledger before an upgrade**: the working clone lives
in the session's sandbox container, so a wiped session takes uncommitted edits
and unpushed commits with it.

Without Docker, install `git`, `jq`, and `curl` on the host and run
`node_modules/.bin/eve start` under systemd instead.
