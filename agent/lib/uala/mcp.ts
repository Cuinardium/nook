import {
  type CallToolResult,
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { log } from "../log.ts";
import {
  HTTP_TIMEOUT_MS,
  UALA_MCP_URL,
  UALA_TOOL_ALLOWLIST,
} from "./config.ts";
import type { UalaToolCaller, WithUalaSession } from "./contracts.ts";
import { UalaError, UalaToolError } from "./errors.ts";
import { createUalaFetch, describeFailure, type FetchImpl } from "./http.ts";
import { getValidAccessToken, rejectAccessToken } from "./tokens.ts";

/**
 * How each tool says the user has no such account, as seen on the real server.
 * The card tool answers `isError`; the USD account is a normal answer in plain
 * text. Every tool matches only its own message, so any other failure is still
 * an error.
 */
const MISSING_ACCOUNT: Readonly<Record<string, RegExp>> = {
  get_recent_transactions:
    /no tiene abierta una caja de ahorro en dólares/iu,
  get_credit_card_transactions: /HTTP 404\b.*no encontró el recurso/isu,
};

type SessionOptions = { fetchImpl?: FetchImpl; timeoutMs?: number };

/**
 * Runs `fn` with one MCP session for all its calls. A 401 means Ualá did not
 * run the request, so only that request is repeated after refreshing, never
 * `fn`. A 401 on the refreshed token leaves the connection waiting for reauth.
 */
export const withUalaSession = (async <T>(
  principalId: string,
  fn: (callTool: UalaToolCaller) => Promise<T>,
  options: SessionOptions = {},
): Promise<T> => {
  const { fetchImpl = fetch, timeoutMs = HTTP_TIMEOUT_MS } = options;
  let token = (await getValidAccessToken(principalId, { fetchImpl }))
    .accessToken;
  // Shared by every call of the session: parallel 401s refresh only once.
  let refreshed: Promise<string> | undefined;

  const authorized = async <R>(attempt: () => Promise<R>): Promise<R> => {
    const used = token;
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) {
        throw err instanceof UalaError
          ? err
          : new UalaError(
              `No se pudo consultar Ualá (${describeFailure(err)}).`,
            );
      }
      log.warn({
        event: "uala.mcp_unauthorized",
        principalId,
        afterRefresh: refreshed !== undefined,
      });
      if (refreshed && used === (await refreshed)) {
        throw rejectAccessToken(principalId, used);
      }
      refreshed ??= getValidAccessToken(principalId, {
        rejectedToken: used,
        fetchImpl,
      }).then((access) => access.accessToken);
      token = await refreshed;
      return await authorized(attempt);
    }
  };

  const { client, transport } = await authorized(async () => {
    const session = createSession(() => token, fetchImpl, timeoutMs);
    // connect() closes the client itself when the handshake fails.
    await session.client.connect(session.transport, { timeout: timeoutMs });
    return session;
  });
  try {
    return await fn(async (toolName, args = {}) => {
      if (!(UALA_TOOL_ALLOWLIST as readonly string[]).includes(toolName)) {
        throw new UalaError("Esa consulta de Ualá no está permitida.");
      }
      const result = await authorized(
        async () =>
          await client.callTool(
            { name: toolName, arguments: args },
            { timeout: timeoutMs },
          ),
      );
      return readToolResult(toolName, result);
    });
  } finally {
    // Best effort: an orphan session expires on Ualá's side.
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}) satisfies WithUalaSession;

/** One-call session. Prefer `withUalaSession` for more than one call. */
export async function callUalaTool<T = unknown>(
  principalId: string,
  toolName: string,
  args: Record<string, unknown> = {},
  options: SessionOptions = {},
): Promise<T> {
  return await withUalaSession(
    principalId,
    async (callTool) => (await callTool(toolName, args)) as T,
    options,
  );
}

function createSession(
  getToken: () => string,
  fetchImpl: FetchImpl,
  timeoutMs: number,
) {
  const ualaFetch = createUalaFetch(fetchImpl, { timeoutMs });
  const transport = new StreamableHTTPClientTransport(new URL(UALA_MCP_URL), {
    authProvider: { token: async () => getToken() },
    // The SDK opens a GET stream for server notifications, which nook does
    // not use. 405 is the protocol's "no such stream", so answer it locally.
    fetch: async (url, init) =>
      init?.method === "GET"
        ? new Response(null, { status: 405 })
        : await ualaFetch(url, init),
    reconnectionOptions: {
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });
  return { client: new Client({ name: "nook", version: "0.1.0" }), transport };
}

function isMissingAccount(toolName: string, text: string): boolean {
  return MISSING_ACCOUNT[toolName]?.test(text.normalize("NFC")) ?? false;
}

function readToolResult(toolName: string, result: CallToolResult): unknown {
  const text = result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  if (result.isError) {
    const status = /\bHTTP (\d{3})\b/iu.exec(text)?.[1];
    throw new UalaToolError(
      toolName,
      status ? Number(status) : null,
      isMissingAccount(toolName, text),
    );
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    if (isMissingAccount(toolName, text)) {
      throw new UalaToolError(toolName, null, true);
    }
    // Returning the raw text would look like "no movements" to the poller.
    throw new UalaError(
      `La consulta ${toolName} de Ualá devolvió una respuesta inválida.`,
    );
  }
}
