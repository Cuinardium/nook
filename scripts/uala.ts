/**
 * Admin CLI for the Ualá integration.
 *
 *   node scripts/uala.ts authorize --principal cuini [--redirect-uri URL]
 *         [--port 8787] [--manual]
 *   node scripts/uala.ts status --principal cuini
 *   node scripts/uala.ts poll --principal cuini [--dry-run]
 *   node scripts/uala.ts revoke --principal cuini
 *
 * authorize registers a dynamic OAuth client for the redirect URI (once),
 * prints the Ualá URL, and waits for the browser callback (or for a pasted
 * redirect URL/code with --manual). Tokens are encrypted with NOOK_TOKEN_KEY
 * and stored in nook.db under the nook principal. Never paste credentials or
 * OTP codes into this tool: they are entered only in Ualá's web login.
 */
import http from "node:http";
import readline from "node:readline";
import { getUserByPrincipal } from "../agent/lib/users.ts";
import {
  completeUalaAuthorization,
  revokeUalaConnection,
  startUalaAuthorization,
} from "../agent/lib/uala/oauth.ts";
import { activeConnectionOrThrow } from "../agent/lib/uala/tokens.ts";
import { getTokenKey } from "../agent/lib/uala/crypto.ts";
import { detectNewUalaTransactions } from "../agent/lib/uala/sync.ts";
import { getConnection } from "../agent/lib/uala/connection-store.ts";
import { listSyncStates } from "../agent/lib/uala/movement-store.ts";

function usage(): never {
  console.log(
    [
      "usage:",
      "  uala.ts authorize --principal P [--redirect-uri URL] [--port 8787] [--manual]",
      "  uala.ts status --principal P",
      "  uala.ts poll --principal P [--dry-run]",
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

function readCodeFromInput(
  line: string,
  expectedState: string,
): { code: string; state: string | null } {
  const trimmed = line.trim();
  if (!trimmed) {
    throw new Error("No se recibió código.");
  }
  if (trimmed.includes("code=") || trimmed.startsWith("http")) {
    const url = new URL(trimmed);
    const error = url.searchParams.get("error");
    if (error) {
      throw new Error(
        `Ualá rechazó la autorización: ${error} ${url.searchParams.get("error_description") ?? ""}`,
      );
    }
    const state = url.searchParams.get("state");
    if (state && state !== expectedState) {
      throw new Error("El state del callback no coincide.");
    }
    const code = url.searchParams.get("code");
    if (!code) {
      throw new Error("La URL no contiene code.");
    }
    return { code, state };
  }
  return { code: trimmed, state: expectedState };
}

async function initializeBaseline(principalId: string): Promise<void> {
  try {
    await detectNewUalaTransactions(principalId);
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
  const auth = await startUalaAuthorization({ principalId, redirectUri });
  console.log("Abrí esta URL en el navegador e iniciá sesión en Ualá:");
  console.log(auth.url);
  console.log(
    "No pegues contraseña ni OTP en la terminal: van solo en la página de Ualá.",
  );

  if (flags.manual === true) {
    console.log(
      "Cuando Ualá redirija a tu navegador (aunque no cargue), pegá acá la URL completa de la barra de direcciones:",
    );
    const rl = readline.createInterface({ input: process.stdin });
    const line = await new Promise<string>((resolve) => {
      rl.once("line", (value) => {
        rl.close();
        resolve(value);
      });
    });
    const parsed = readCodeFromInput(line, auth.state);
    const result = await completeUalaAuthorization({
      principalId,
      redirectUri,
      code: parsed.code,
      verifier: auth.verifier,
    });
    console.log(
      `Ualá conectada para ${principalId}. scope=${result.scope} expiresAt=${new Date(result.expiresAt).toISOString()}`,
    );
    await initializeBaseline(principalId);
    return;
  }

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== "/callback") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("uala callback\n");
        return;
      }
      const err = url.searchParams.get("error");
      if (err) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end("<h1>Error de autorización</h1>");
        server.close();
        reject(
          new Error(
            `Ualá rechazó la autorización: ${err} ${url.searchParams.get("error_description") ?? ""}`,
          ),
        );
        return;
      }
      const state = url.searchParams.get("state");
      if (state !== auth.state) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("invalid state");
        return;
      }
      const received = url.searchParams.get("code");
      if (!received) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("missing code");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<h1>OK</h1><p>Authorization received.</p>",
      );
      server.close();
      resolve(received);
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      console.log(
        `Esperando callback en http://127.0.0.1:${port}/callback (redirect_uri registrada: ${redirectUri}).`,
      );
    });
  });
  const result = await completeUalaAuthorization({
    principalId,
    redirectUri,
    code,
    verifier: auth.verifier,
  });
  console.log(
    `Ualá conectada para ${principalId}. scope=${result.scope} expiresAt=${new Date(result.expiresAt).toISOString()}`,
  );
  await initializeBaseline(principalId);
}

function status(flags: Record<string, string | boolean>): void {
  const principalId = requirePrincipal(flags);
  const connection = getConnection(principalId);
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
  const dryRun = flags["dry-run"] === true;
  const result = await detectNewUalaTransactions(principalId, {
    initialize: !dryRun,
  });
  console.log(
    JSON.stringify(
      {
        principalId,
        dryRun,
        sources: result.sources.map((source) => ({
          source: source.source,
          initialized: source.initialized,
          fetched: source.fetched,
          newCount: source.newTransactions.length,
          error: source.error,
        })),
        newTransactions: result.newTransactions.map((tx) => ({
          source: tx.source,
          ualaId: tx.id ?? tx.key,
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
