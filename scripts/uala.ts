/**
 * Admin CLI for the Ualá integration.
 *
 *   node scripts/uala.ts authorize --principal cuini [--redirect-uri URL]
 *         [--port 8787] [--manual]
 *   node scripts/uala.ts status --principal cuini
 *   node scripts/uala.ts poll --principal cuini [--init-baseline]
 *   node scripts/uala.ts revoke --principal cuini
 *
 * authorize registers a dynamic OAuth client for the redirect URI (once),
 * prints the Ualá URL, and waits for the browser callback (or, with --manual,
 * for the full redirect URL to be pasted). Tokens are encrypted with
 * NOOK_TOKEN_KEY and stored in nook.db under the nook principal. Never paste
 * credentials or OTP codes into this tool: they are entered only in Ualá's web
 * login.
 *
 * poll shows the movements the cron would detect and changes nothing. With
 * --init-baseline it stores them: as history already seen on an account without
 * a baseline, and as new movements for the cron to deliver on any other.
 * --dry-run is the old name of the default and always wins.
 */
import readline from "node:readline/promises";
import { getUserByPrincipal } from "../agent/lib/users.ts";
import { getConnectionInfo } from "../agent/lib/uala/connection-store.ts";
import { getTokenKey } from "../agent/lib/uala/crypto.ts";
import { listSyncStates } from "../agent/lib/uala/movement-store.ts";
import {
  type AuthorizationCallback,
  readPastedCallback,
  waitForLocalCallback,
} from "../agent/lib/uala/oauth-callback.ts";
import {
  completeUalaAuthorization,
  revokeUalaConnection,
  startUalaAuthorization,
  type UalaAuthorization,
} from "../agent/lib/uala/oauth.ts";
import { detectNewUalaTransactions } from "../agent/lib/uala/sync.ts";
import { activeConnectionOrThrow } from "../agent/lib/uala/tokens.ts";

const AUTHORIZATION_TIMEOUT_MS = 10 * 60_000;

function usage(): never {
  console.log(
    [
      "usage:",
      "  uala.ts authorize --principal P [--redirect-uri URL] [--port 8787] [--manual]",
      "  uala.ts status --principal P",
      "  uala.ts poll --principal P [--init-baseline]",
      "  uala.ts revoke --principal P",
    ].join("\n"),
  );
  process.exit(1);
}

function parseFlags(
  args: string[],
): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg?.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function stringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function requirePrincipal(flags: Record<string, string | boolean>): string {
  const principal = stringFlag(flags, "principal");
  if (!principal) {
    usage();
  }
  const user = getUserByPrincipal(principal);
  if (!user) {
    throw new Error(`No existe el usuario ${principal} en el registro.`);
  }
  return user.principalId;
}

async function initializeBaseline(principalId: string): Promise<void> {
  try {
    const { sources } = await detectNewUalaTransactions(principalId, {
      initialize: true,
    });
    const failed = sources.filter((source) => source.error);
    if (failed.length > 0) {
      throw new Error(
        `fallaron: ${failed.map((source) => source.source).join(", ")}`,
      );
    }
    console.log(
      "Línea base de movimientos inicializada: el historial existente no se notifica; los movimientos nuevos los detecta el cron.",
    );
  } catch (err) {
    console.log(
      `Aviso: no se pudo inicializar la línea base ahora (${err instanceof Error ? err.message : String(err)}); el cron la inicializará en la próxima corrida.`,
    );
  }
}

async function authorize(
  flags: Record<string, string | boolean>,
): Promise<void> {
  const principalId = requirePrincipal(flags);
  getTokenKey();
  const port = Number(stringFlag(flags, "port") ?? 8787);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("--port inválido");
  }
  const redirectUri =
    stringFlag(flags, "redirect-uri") ??
    process.env.NOOK_UALA_REDIRECT_URI ??
    `http://127.0.0.1:${port}/callback`;
  const authorization = await startUalaAuthorization({
    principalId,
    redirectUri,
  });
  console.log("Abrí esta URL en el navegador e iniciá sesión en Ualá:");
  console.log(authorization.url);
  console.log(
    "No pegues contraseña ni OTP en la terminal: van solo en la página de Ualá.",
  );
  const callback =
    flags.manual === true
      ? await promptForCallback(authorization)
      : await waitForLocalCallback({
          port,
          state: authorization.state,
          timeoutMs: AUTHORIZATION_TIMEOUT_MS,
          onListening: () =>
            console.log(
              `Esperando callback en http://127.0.0.1:${port} (redirect_uri registrada: ${redirectUri}).`,
            ),
        });
  const result = await completeUalaAuthorization(authorization, callback);
  console.log(
    `Ualá conectada para ${principalId}. scope=${result.scope} expiresAt=${new Date(result.expiresAt).toISOString()}`,
  );
  await initializeBaseline(principalId);
}

async function promptForCallback(
  authorization: UalaAuthorization,
): Promise<AuthorizationCallback> {
  console.log(
    "Cuando Ualá redirija a tu navegador (aunque no cargue), pegá acá la URL completa de la barra de direcciones:",
  );
  const rl = readline.createInterface({ input: process.stdin });
  // Closing the input on timeout ends the loop, like a closed stdin does.
  const timer = setTimeout(() => rl.close(), AUTHORIZATION_TIMEOUT_MS);
  try {
    for await (const line of rl) {
      return readPastedCallback(line, authorization);
    }
    throw new Error("No se recibió la URL de Ualá.");
  } finally {
    clearTimeout(timer);
    rl.close();
  }
}

function status(flags: Record<string, string | boolean>): void {
  const principalId = requirePrincipal(flags);
  const connection = getConnectionInfo(principalId);
  if (!connection) {
    console.log(JSON.stringify({ principalId, connected: false }, null, 2));
    return;
  }
  console.log(
    JSON.stringify(
      {
        principalId,
        connected: true,
        scope: connection.scope,
        expiresAt: new Date(connection.expiresAt).toISOString(),
        connectedAt: connection.connectedAt,
        updatedAt: connection.updatedAt,
        reauthRequiredAt: connection.reauthRequiredAt,
        lastError: connection.lastError,
        clientId: connection.clientId,
        redirectUri: connection.redirectUri,
        sync: listSyncStates(principalId),
      },
      null,
      2,
    ),
  );
}

async function poll(
  flags: Record<string, string | boolean>,
): Promise<void> {
  const principalId = requirePrincipal(flags);
  activeConnectionOrThrow(principalId);
  const initialize =
    flags["init-baseline"] === true && flags["dry-run"] === undefined;
  const result = await detectNewUalaTransactions(principalId, { initialize });
  console.log(
    JSON.stringify(
      {
        principalId,
        dryRun: !initialize,
        sources: result.sources.map((source) => ({
          source: source.source,
          initialized: source.initialized,
          fetched: source.fetched,
          newCount: source.newTransactions.length,
          issues: source.issues,
          possibleGap: source.possibleGap,
          error: source.error,
        })),
        newTransactions: result.newTransactions.map((tx) => ({
          source: tx.source,
          ualaId: tx.ualaId,
          date: tx.date,
          amount: tx.amount,
          currency: tx.currency,
          direction: tx.direction,
          state: tx.state,
          title: tx.title,
          detail: tx.detail,
        })),
      },
      null,
      2,
    ),
  );
}

async function revoke(
  flags: Record<string, string | boolean>,
): Promise<void> {
  const principalId = requirePrincipal(flags);
  const result = await revokeUalaConnection(principalId);
  console.log(JSON.stringify({ principalId, ...result }, null, 2));
  if (result.hadConnection && !result.revokedRemote) {
    console.error(
      "Se borró la conexión local, pero NO se pudo revocar el acceso en Ualá. Revocalo desde la app de Ualá, en las conexiones autorizadas.",
    );
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  switch (command) {
    case "authorize":
      await authorize(flags);
      return;
    case "status":
      status(flags);
      return;
    case "poll":
      await poll(flags);
      return;
    case "revoke":
      await revoke(flags);
      return;
    default:
      usage();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
