# Plan de upgrade: eve 1.0.2 → 1.7.0

- **Estado anterior:** `eve@1.0.2`
- **Objetivo:** `eve@1.7.0` (1.1.0 → 1.7.0, siete minors y un patch)
- **Rama:** `upgrade/eve-1.7`
- **Fecha:** 2026-12-03

## Resumen

Ningún breaking change toca código de nook: typecheck, lint, tests y `eve build` pasan sin
cambios. Las diferencias son de runtime (sandbox que se detiene por inactividad, store local en
SQLite) y un lote de fixes que nook recibe gratis. Queda el smoke test en Telegram.

## Fase 0 — Bump de dependencias ✅

| Paquete | Antes | Después |
| --- | --- | --- |
| `eve` | `1.0.2` | `1.7.0` (pin exacto) |
| `ai` | `^7.0.175` | `^7.0.188` (eve exige ≥ 7.0.172) |
| `@ai-sdk/openai-compatible` | `^3.0.93` | `^3.0.98` |

Resultado: `npm run typecheck` ✅ · `npm run lint` ✅ · `npm test` ✅ (46/46) ·
`eve build` ✅ con el Docker rootless, sin diagnósticos.

## Fase 1 — Cambios de runtime a tener en cuenta

- **Sandbox se detiene por inactividad (1.1.0).** Tras 5 min sin actividad, eve detiene el
  contenedor de la sesión; el próximo turno que lo use lo reanuda. Los archivos persisten (clone
  del ledger y edits sin commitear incluidos). `defineSandbox` no vuelve a correr al reanudar,
  y nook no arranca procesos largos en el sandbox, así que no se pierde nada. Se mantiene el
  default. Para volver al comportamiento anterior: `idleTimeoutMs: false` en
  `DockerSandbox.environment(...)`.
- **Store local en SQLite (1.1.0).** `.eve/.workflow-data` pasa de un JSON por entidad a
  `world.db`. No migra runs viejos: irrelevante porque cada deploy borra las sesiones. Después
  del deploy se pueden borrar `runs`, `events`, `steps`, `hooks`, `waits`, `streams`,
  `snapshots` y `.locks` del volumen (si quedaran). `eve start` exige auth de cola
  (`WORKFLOW_QUEUE_AUTH=off` no se usa).
- **Workflow 5.8.0 (1.5.0).** Runs nuevos usan spec 10. Las migraciones de Postgres no aplican.
- **`bash` largo → tarea en background (1.6.0).** Pasados 120 s el comando se promueve a tarea
  y el modelo recibe `eve__task_wait` / `eve__task_cancel`. `hledger`/`git` no llegan a eso; la
  auditoría ya maneja `status: "running"` y registra los tools nuevos por el caso `default`.
- **`read_file` / `write_file` (1.6.0).** Aceptan `path` como alias de `filePath` (se normaliza
  antes de ejecutar) y el modelo ve texto plano. El output estructurado en `call.settled` no
  cambia: `audit-fields.ts` sigue funcionando.

## Fixes relevantes que llegan gratis

- Approvals aceptadas se conservan si se reintenta el step (no se vuelve a pedir el `push`).
- Turnos reintentados conservan el caller: evita rechazos falsos entre principals.
- Model runs `abandoned` no dejan texto/reasoning duplicado en mensajes.
- Request rechazado por largo → compacta y reintenta una vez (nook declara la ventana a mano).
- `defineDynamic` se reevalúa tras compactar a mitad de turno y su caché se libera al cerrar el
  turno (leak de memoria en procesos largos).
- Pulls de imágenes base de Docker reintentan ante errores transitorios.

## Fase 2 — Smoke test (Telegram) ⏳ pendiente

1. Saludo sin herramientas → no levanta sandbox.
2. Registrar una compra → `edit_file`/`write_file`, commit local, card de push, aprobar.
3. Esperar > 5 min, mandar otro mensaje que use el sandbox → el contenedor se reanuda y el
   clone sigue en el mismo commit (ver `docker ps -a` y el log `sandbox.ready`).
4. Comprobante adjunto (imagen/PDF).
5. `npm run eval`.

## Fase 3 — Deploy

Según README (push del ledger antes, wipe de sesiones, build en el host).

---

# Features nuevas para adoptar después

1. **Evals con historial** (`t.session({ history })`, 1.6.0): arrancar desde una conversación
   previa (texto y tool calls completados) sin correr los turnos anteriores. Casos: "borrador →
   confirma → card de push", "conflicto en pull → explica".
2. **`ctx.end()` en hooks** (1.4.0): cerrar una sesión desde un hook. Candidatos: comando
   `/nuevo`, o retirar sesiones idle ya pusheadas para que el deploy no dependa de avisar.
3. **`offloadContent()`** (1.4.0): resultados de tool grandes a un archivo en el sandbox. Sólo si
   `update_prices`/`web_fetch` empiezan a devolver payloads grandes.
4. **`ctx.waitUntil()` en handlers de canal** (1.1.0): el typing de Telegram sin bloquear el turno.
