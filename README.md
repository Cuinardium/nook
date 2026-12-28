# nook

Nook is a personal bookkeeping assistant on Telegram, built with the [eve](https://eve.dev/docs) agent framework. You message it in Spanish (rioplatense); it records your purchases, income, and gains as hledger transactions in your own ledger repo, one approved entry = one commit + push.

## How it works

- **Channel**: Telegram (`agent/channels/telegram.ts`). Confirmations use inline Approve/Reject buttons via eve's human-in-the-loop rendering.
- **Model**: OpenCode Go models through an OpenAI-compatible endpoint (`agent/agent.ts`).
- **Sandbox**: each turn runs in a Docker sandbox with the user's ledger repo at `/workspace/ledger` and `hledger` available. It has no network and never holds the forge token.
- **Approval flow**: the assistant drafts the full transaction in chat first and commits locally with git. `push` (`agent/tools/push.ts`) always asks when there is something to push: it rebases first, then the card lists the commits, the number of transactions, the files and any existing lines that change. The approval is valid only for that exact commit on that exact remote tip. `pull` (`agent/tools/pull.ts`) rebases on the remote without pushing.
- **Network git**: fetch and push run in the app container (`agent/lib/forge.ts`), which must be able to reach the forge over HTTPS; commits cross to and from the sandbox as git bundles. The remote URL comes from the user registry, never from the sandbox. Redirects are not followed, so register the repo's final URL. The repo must have at least one commit: a session cannot start on an empty one.
- **Prices**: `update_prices` (`agent/tools/update_prices.ts`) refreshes commodity prices before valuing positions in ARS.
- **Attachments**: Telegram photos, screenshots and PDFs up to 10 MB are accepted and read natively by the model (verified against OpenCode Go for JPEG and PDF, including scanned ones). They cover receipts and multi-row extracts such as homebanking movements or broker (ALyC) operations; each movement becomes its own hledger entry.
- **Ualá (MCP)**: conexión de solo lectura por usuario (`agent/connections/uala.ts`), con alta por CLI y un cron cada 15 minutos que propone los asientos de los movimientos nuevos sin commitear. Ver [Ualá](#ualá-mcp).
- **Hooks**: `agent/hooks/audit.ts` writes the activity trail to stdout; `agent/hooks/owner.ts` captures the session owner.
- **Skill**: `agent/skills/hledger-entry` holds the journal-writing conventions.
- **Users**: allowlisted principals map Telegram IDs to ledger repos (`NOOK_USERS`), managed with `node scripts/users.ts list|add|remove`.
- **Identity**: the eve principal is eve's own Telegram identity (`telegram:<userId>`, from `defaultTelegramAuth`), the same one eve gives approval-button presses. The registry user (`cuini`, …) is resolved from it in `agent/lib/caller.ts`; it is never stamped over the principal, because a person whose text and buttons are two principals deadlocks on a pending approval. Audit rows still log `principalId` as the registry user.

## Ualá (MCP)

La integración con Ualá es de **solo lectura** y se autoriza una vez por usuario,
fuera de Telegram. Solo expone saldo, movimientos de caja de ahorro y movimientos
de tarjeta de crédito, con los permisos `accounts:read` y `cards:read`.

Requiere `NOOK_TOKEN_KEY` (32 bytes en base64, base64url o hex) para cifrar las
credenciales en `nook.db`. Guardá una copia fuera del host: si se pierde o
cambia, cada usuario tiene que conectar Ualá de nuevo.

```sh
openssl rand -base64 32   # valor para NOOK_TOKEN_KEY en el .env del host
```

### Comandos

Corren contra la base del servidor, con la misma `NOOK_TOKEN_KEY` del bot. Con el
contenedor en marcha, desde `~/nook`:

```sh
docker compose exec nook node scripts/uala.ts authorize --principal cuini --manual
docker compose exec nook node scripts/uala.ts status --principal cuini
docker compose exec nook node scripts/uala.ts poll --principal cuini
docker compose exec nook node scripts/uala.ts revoke --principal cuini
```

- `authorize --manual` imprime la URL de Ualá. Abrila en cualquier navegador,
  iniciá sesión (la contraseña y el OTP van solo en la página de Ualá) y aprobá.
  El navegador termina en `http://127.0.0.1:.../callback`, que no carga: pegá
  esa URL completa en la terminal. Sin `--manual` el CLI espera el callback en
  `--port` (8787), útil si el navegador corre en la misma máquina.
- `status` muestra la conexión, el vencimiento y la última consulta por cuenta.
- `poll` muestra lo que detectaría el cron y no cambia nada. Con
  `--init-baseline` lo guarda: en una cuenta sin inicializar marca el historial
  como ya visto; en las demás deja los movimientos nuevos listos para que el cron
  los mande.
- `revoke` revoca el acceso y borra las credenciales locales. Si Ualá no
  responde, avisa: en ese caso terminá de desvincular nook desde la app.
- `scripts/users.ts remove` también revoca Ualá, así que necesita red y
  `NOOK_TOKEN_KEY`.

Si la conexión vence o se revoca desde la app, nook avisa una vez por Telegram y
hay que correr `authorize` de nuevo.

### Cron

`agent/schedules/uala-sync.ts` corre cada 15 minutos con `eve start`. La primera
consulta de cada cuenta guarda una línea base sin avisar; después, los
movimientos nuevos van al chat privado del dueño para que nook escriba los
asientos **sin commitear**, cada uno con el tag `; uala-id: <id>`.

- **No interrumpe.** Si hay un turno en curso o una aprobación abierta, espera a
  la próxima corrida (`uala.sync.deferred` en los logs).
- **No pierde movimientos.** Cada uno queda pendiente en `nook.db` hasta que su
  `uala-id` está en el remoto del ledger o el usuario lo descarta
  (`uala_discard`, con aprobación). Si un deploy borra la sesión o el turno
  falla, se reenvía después de revisar el remoto.
- **Avisa cuando se traba**, una sola vez: tras 5 turnos fallidos deja de
  insistir con esos movimientos. También avisa si hay que reconectar, si pudo
  quedar un hueco, o si pasan más de 24 horas sin poder leer una cuenta o entregar
  lo pendiente (por ejemplo, por una aprobación sin responder).
- Los datos de movimientos cerrados se borran a los 90 días.

En desarrollo se puede disparar a mano:

```sh
curl -X POST http://localhost:2000/eve/v1/dev/schedules/uala-sync
```

El formato de la caja de ahorro en pesos está verificado con movimientos reales.
El de la cuenta en dólares y el de la tarjeta de crédito no: si difiere, el cron
lo registra como problema en los logs y no guarda el movimiento. Los nombres de
campos se ajustan en `agent/lib/uala/movement-schema.ts`.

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
| `uala.sync.*` | what the Ualá cron did for each user: `polled`, `notified`, `deferred`, `failed` |
| `uala.token_*` / `uala.reauth_required` / `uala.mcp_unauthorized` | each refresh and rejection, with the minutes since the login (`sessionMinutes`) and to the token's expiry (`minutesToExpiry`) |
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

```sh
# The life of a Ualá connection, from login to rejection.
docker logs nook-nook-1 --since 24h 2>&1 | grep -a '^{' \
  | jq -c 'select(.event // "" | test("^uala\\.(token|reauth|mcp)")) | {ts, event, principalId, sessionMinutes, minutesToExpiry, reason, detail, msg}'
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
`/data/nook.db` (user registry, Ualá credentials and movements) lives on its own
volume and is untouched. Ualá movements that were not on the ledger's remote yet
are sent again after the wipe.

### Upgrading eve

An eve upgrade is a normal deploy: the session wipe in step 3 is what makes it
safe. Push every ledger first.

`eve build` leaves the template in the daemon, so `eve start` finds it with no
artifact transport, and later builds reuse it unless the sandbox definition, the
skill files, or the generated Dockerfile change. The container needs the host
socket and three persistent volumes:

```yaml
services:
  nook:
    image: nook:latest
    restart: unless-stopped
    # A runaway sandbox costs a restart, not the host.
    mem_limit: 2g
    env_file: .env
    environment:
      NOOK_DB_PATH: /data/nook.db
    volumes:
      - nook_state:/app/.eve
      # Sessions live here. A mount at /app/.eve alone leaves them on an
      # anonymous volume that `docker compose down -v` deletes silently.
      - nook_workflows:/app/.eve/.workflow-data
      # User registry, Ualá credentials and movements. Never wiped.
      - nook_data:/data
      - /var/run/docker.sock:/var/run/docker.sock

volumes:
  nook_state:
  nook_workflows:
    name: nook_workflows
  nook_data:
```

Or without compose:

```sh
docker run -d --name nook -p 3000:3000 \
  --mount type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock \
  --mount type=volume,source=nook_state,target=/app/.eve \
  --mount type=volume,source=nook_workflows,target=/app/.eve/.workflow-data \
  --mount type=volume,source=nook_data,target=/data \
  -e NOOK_DB_PATH=/data/nook.db \
  --env-file .env nook
```

All three matter: `/data` holds the user registry and the Ualá data,
`/app/.eve/.workflow-data` the sessions, and `/app/.eve` the sandbox cache. Restarts keep them; a deploy wipes the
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
