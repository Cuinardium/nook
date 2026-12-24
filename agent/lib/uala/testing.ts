/** Fakes of Ualá for the tests. Nothing here ever contacts the real one. */
import http from "node:http";
import type { AddressInfo } from "node:net";

export const METADATA = {
  issuer: "https://mcp.uala.bank",
  authorization_endpoint: "https://mcp.uala.bank/authorize",
  token_endpoint: "https://mcp.uala.bank/token",
  registration_endpoint: "https://mcp.uala.bank/register",
  revocation_endpoint: "https://mcp.uala.bank/revoke",
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export type RecordedRequest = {
  path: string;
  body: string;
  redirect?: string;
};

/** An injected fetch: metadata is built in, `routes` answer the other paths. */
export function fakeFetch(
  routes: Record<
    string,
    (body: string, init: RequestInit) => Response | Promise<Response>
  >,
  metadata: unknown = METADATA,
): typeof fetch & { requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const impl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    const body = String(init.body ?? "");
    requests.push({ path, body, redirect: init.redirect });
    if (path === "/.well-known/oauth-authorization-server") {
      return json(metadata);
    }
    return (await routes[path]?.(body, init)) ?? new Response(null, { status: 404 });
  };
  return Object.assign(impl as typeof fetch, { requests });
}

/** Real fetch, with Ualá's origin replaced by a local server. */
export function fetchVia(port: number): typeof fetch {
  return async (input, init) =>
    await fetch(
      String(input).replace("https://mcp.uala.bank", `http://127.0.0.1:${port}`),
      init,
    );
}

export async function listen(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => void,
): Promise<{ port: number; close: () => void }> {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
    }
    handler(req, res, body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
