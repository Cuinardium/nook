# Plan de upgrade: eve 1.7.0 → 1.27.0

- **Estado anterior:** `eve@1.7.0`
- **Objetivo:** `eve@1.27.0` (1.8.0 → 1.27.0, veinte minors)
- **Rama:** `upgrade/eve-1.27`
- **Fecha:** 2026-12-24

## Resumen

Ningún breaking change de 1.8 → 1.27 toca código de nook: typecheck, lint, tests, `eve info`
y `eve build` pasan sin tocar `agent/`. Las diferencias son de runtime (límites de steps y de
salida de tools, sesiones por versión, compaction y Telegram) y un lote de fixes que nook recibe
gratis. Queda el smoke test en Telegram y confirmar `eve build` en el host de deploy.

## Fase 0 — Bump de dependencias ✅

| Paquete | Antes | Después |
| --- | --- | --- |
| `eve` | `1.7.0` | `1.27.0` (pin exacto) |
| `ai` | `^7.0.188` | `^7.1.20` (eve 1.27 exige `^7.1.4`) |
| `@ai-sdk/openai-compatible` | `^3.0.98` | `^3.0.112` |
| `zod` | `^4.6.7` | `^4.6.7` (sin cambio; eve exige `^4.6.7`) |

Resultado: `npm run typecheck` ✅ · `npm run lint` ✅ · `npm test` ✅ (46/46) ·
`npx eve info --json` ✅ (0 diagnósticos; `web_search` deshabilitado ya no aparece en `tools` ni
`toolInputSchemas`) · `npx eve build --skip-sandbox-prewarm` ✅.

`npx eve build` completo (con prewarm del template Docker) ✅ usando una copia local de la imagen
base: en esta devbox el `sudo` de `ghcr.io/vercel/eve:dockerfile-8859ed401f25` falla con PAM
(`account validation failure, is your account locked?`) y el `prepare` no puede correr `apt-get`.
El mismo fallo aparece con la imagen de `eve@1.7.0`, así que no lo introduce el upgrade. En el host
`nook` hay que validar `npx eve build` con la imagen publicada normal antes de tocar el deploy.

## Fase 1 — Cambios de runtime a tener en cuenta

- **Sesiones por versión (1.11–1.13).** Workflow actualiza a 5.10.1 con speculative decisions por
  defecto, y 1.13 cambia los step IDs de runs locales sin versión: los runs viejos no reanudan.
  nook ya wipes todas las sesiones en cada deploy; no hay migración de Postgres (el mundo es local
  SQLite). Mantener el wipe del README.
- **Límite de steps por turno (1.24 → 1.26).** 1.24 subió el default de 50 a 200 y 1.26 quitó
  `defaultMaxStepsHarness` de `defaultCoreHarness`: un turno ya no tiene límite de steps por
  defecto salvo que se declare `createMaxStepsHarness()` / `defaultMaxStepsHarness()`. No es un
  breaking de código, pero es un riesgo de loops largos/costo a evaluar.
- **Presupuesto de salida de tools (1.26).** `defaultCoreHarness` aplica por defecto un tope de
  48.000 bytes UTF-8 a la salida de tools que ve el modelo (se puede subir o desactivar con
  `maxBytes: Infinity`). Afecta `bash`/`web_fetch` con payloads grandes; la auditoría sigue
  resumiendo forma y bytes, no contenido.
- **`read_file` / `edit_file` (1.12).** Rechazan archivos de más de 20 MiB con un error que manda
  a operar desde el sandbox; los journals de nook quedan lejos de ese límite.
- **Compaction (1.13–1.26).** 1.22 retiró `experimental.compaction` /
  `eve/experimental/compaction` y lo reemplazó por `experimental.harness` / `HarnessMount`. nook
  usa la config estándar `compaction: { threshold, modelContextWindowTokens }`, así que no hay
  cambio de código. 1.26 suma fixes de text compaction y de estimación de tokens; siguen siendo
  relevantes porque nook declara la ventana a mano (`NOOK_MODEL_CONTEXT_TOKENS`).
- **Telegram (1.10, 1.25).** Los grupos ahora comparten una sesión por chat/topic; nook sólo
  acepta chats privados (`onMessage` rechaza el resto), así que no cambia nada. Las cards de
  approval muestran el input de la tool bajo el prompt, pero `push` tiene `inputSchema` vacío:
  la aprobación sigue siendo ciega. Los botones usan claves cortas compatibles con el límite de
  64 bytes de callback data de Telegram.
- **`eveChannel` y acceso a sesiones (1.10).** Las rutas de sesión sólo sirven a los miembros de
  la sesión. `localDev()` y `vercelOidc()` (las credenciales que usa nook en `channels/eve.ts`)
  conservan acceso amplio; si en el futuro `eve eval --url` u otra tooling necesita leer sesiones
  ajenas, declarar `sessionAccess`.
- **Validación de eventos (1.17).** eve rechaza al compilar event keys desconocidos en hooks,
  canales y Slack renderers. `eve info` con 0 diagnósticos confirma que los eventos de
  `hooks/audit.ts` y `channels/telegram.ts` son válidos.
- **Docker sandbox (1.10, 1.25).** Se precalientan sandboxes y conexiones mientras el modelo
  todavía está emitiendo el tool call, y los templates Docker copian recursos con `docker cp`
  cuando el daemon no ve el filesystem del agente. Aplica al esquema de nook (contenedor con
  socket del daemon del host).
- **`undici` (1.21).** eve dejó de depender de `undici`; nook no lo importa.
- **Fuera de alcance para nook:** `promptCache.experimentalCacheAwareWaits` (1.19), `tracePolicy`
  / transcripts de AI Gateway (1.14), self-modification, Slack/Linear/MCP, `agent({ models })`,
  `createSleep` (1.27) y `eve info` (1.27).

## Fixes relevantes que llegan gratis

- **Tools con `toModelOutput` propio (1.23):** se preserva el formato custom cuando una durable
  tool termina con error; aplica a `push` y `pull` (`ledgerModelOutput` con `error-text`).
- **Approvals rechazadas (1.26):** si el usuario rechaza o cancela, el modelo ahora recibe que
  fue una persona quien declinó (distinto de una denegación de política), útil para el flujo de
  `push`.
- **Usage y cancelaciones (1.11, 1.26):** se registra el usage del modelo interrumpido al
  cancelar un turno y se sanean lecturas de tokens/costos `NaN`, infinitas o negativas.
- **Auditoría de calls inválidas (1.11):** las calls rechazadas por schema o tool desconocido
  ahora emiten `call.requested` con `inputError` y luego `call.settled` fallido; el hook de
  auditoría ya contempla `inputError`.
- **Steering (1.23, 1.26):** mensajes nuevos pueden interrumpir pasos posteriores del modelo
  antes de que emitan texto; trabajo backgroundable (`bash`) se promueve a tarea al llegar un
  steering message.
- **Compaction (1.12, 1.17, 1.24, 1.26):** no compacta de más con system prompt o tools grandes,
  estima mejor salidas densas, corrige checkpoints y budget de tokens.
- **Telegram / canales (1.10–1.26):** media type con parámetros se acepta sin rechazo exacto de
  allowlist, paginación de adjuntos, reenvío de cards no aceptadas, y fixes de PDF/adjuntos.
- **Docker sandbox (1.18, 1.25):** libera locks de GitHub al cancelar y reintenta fallos
  transitorios al preparar imágenes/templates.

## Fase 2 — Deploy y smoke test ⏳ pendiente

1. En el host `nook` (rootless Docker): `npm ci` y `npx eve build`. Verificar que el template
   `root` corre `sudo apt-get update && sudo apt-get install hledger jq curl` sin el fallo de PAM
   visto en la devbox.
2. Seguir el deploy del README: backup y wipe de `nook_workflows`, borrar contenedores con
   `eve.sandbox=1`, `docker build -t nook .`, `docker compose up -d`.
3. Smoke test en Telegram:
   - saludo sin herramientas → no levanta sandbox;
   - registrar una compra → `edit_file`/`write_file`, commit local, card de push, aprobar;
   - comprobar que la card de `push` sigue mostrando sólo el prompt (aprobación ciega);
   - adjunto imagen/PDF;
   - esperar > 5 min y otro mensaje que use sandbox → se reanuda con el clone intacto;
   - `pull` con cambios remotos y un conflicto de rebase.
4. `npm run eval`.

## Fase 3 — Features nuevas para adoptar después

1. **`createMaxStepsHarness()`** (1.22/1.26): poner un techo explícito de steps por turno si
   interesa acotar loops/costo ahora que no hay default.
2. **`eveChannel({ sessionAccess })`** (1.10): habilitar callers externos si se empieza a usar
   `eve eval --url` u otra tooling contra sesiones creadas por Telegram.
3. **Overrides de tool output budget** (1.26): si los 48 KB por defecto recortan algo que el
   modelo necesita, subir el presupuesto en vez de volver a `Infinity` global.
4. **Telegram `ctx.waitUntil()`** (1.1, todavía pendiente del plan 1.7): typing sin bloquear el
   turno.
5. **`Session.reply()`** (1.11): respuestas literales desde hooks/comandos sin llamar al modelo.
