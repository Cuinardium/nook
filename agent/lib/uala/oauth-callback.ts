import http from "node:http";
import { UalaError } from "./errors.ts";

export type AuthorizationCallback = { code: string; iss?: string };

/**
 * Reads the redirect of an authorization. Returns null when `state` does not
 * match: whoever sent it did not start this authorization, so nothing else in
 * it, not even `error`, is trusted.
 */
export function readAuthorizationCallback(
  params: URLSearchParams,
  expectedState: string,
): AuthorizationCallback | null {
  if (params.get("state") !== expectedState) {
    return null;
  }
  const error = params.get("error");
  if (error !== null) {
    throw new UalaError(
      error === "access_denied"
        ? "La autorización fue rechazada en Ualá."
        : "Ualá devolvió un error al autorizar.",
    );
  }
  const code = params.get("code");
  if (!code) {
    throw new UalaError("La respuesta de Ualá no trae el código.");
  }
  return { code, iss: params.get("iss") ?? undefined };
}

/** Reads the redirect URL the user pasted. A bare code cannot prove its origin. */
export function readPastedCallback(
  line: string,
  expected: { redirectUri: string; state: string },
): AuthorizationCallback {
  const url = URL.parse(line.trim());
  const redirect = new URL(expected.redirectUri);
  if (url?.origin !== redirect.origin || url.pathname !== redirect.pathname) {
    throw new UalaError(
      `Pegá la URL completa de la barra de direcciones; empieza con ${expected.redirectUri}`,
    );
  }
  const callback = readAuthorizationCallback(url.searchParams, expected.state);
  if (!callback) {
    throw new UalaError(
      "El state de la URL falta o no coincide con esta autorización.",
    );
  }
  return callback;
}

/**
 * Waits for the browser redirect on a loopback server. Responses are fixed
 * strings: nothing from the request is echoed back. The path is not checked
 * because a proxy (`tailscale serve`) may rewrite it; `state` is the gate.
 */
export async function waitForLocalCallback(input: {
  port: number;
  state: string;
  timeoutMs: number;
  onListening?: (port: number) => void;
}): Promise<AuthorizationCallback> {
  let resolve!: (callback: AuthorizationCallback) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<AuthorizationCallback>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  const server = http.createServer((req, res) => {
    const reply = (status: number, text: string) => {
      res.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        connection: "close",
      });
      res.end(`${text}\n`);
    };
    const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
    try {
      const callback =
        url && readAuthorizationCallback(url.searchParams, input.state);
      if (!callback) {
        reply(404, "Este pedido no corresponde a la autorización en curso.");
        return;
      }
      reply(200, "Listo. Ya podés cerrar esta página y volver a la terminal.");
      resolve(callback);
    } catch (err) {
      reply(400, "La autorización no se completó. Mirá la terminal.");
      reject(err);
    }
  });
  const timer = setTimeout(
    () =>
      reject(
        new UalaError("Se agotó el tiempo de espera de la autorización de Ualá."),
      ),
    input.timeoutMs,
  );
  server.on("error", reject);
  server.listen(input.port, "127.0.0.1", () => {
    const address = server.address();
    input.onListening?.(
      typeof address === "object" && address ? address.port : input.port,
    );
  });
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
