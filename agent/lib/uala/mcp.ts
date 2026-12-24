import { UALA_MCP_URL } from "./config.ts";
import { markConnectionReauth } from "./connection-store.ts";
import {
  UalaError,
  UalaReauthRequiredError,
  UalaUnauthorizedError,
} from "./errors.ts";
import { httpFetch, type FetchImpl } from "./oauth.ts";
import { getValidAccessToken } from "./tokens.ts";

type McpResponse = {
  status: number;
  headers: Headers;
  text: string;
};

type McpSession = {
  sessionId: string | null;
  token: string;
};

function parseJsonRpc(
  text: string,
  contentType: string,
  expectedId?: number,
): Record<string, unknown> | null {
  if (contentType.includes("text/event-stream")) {
    let fallback: Record<string, unknown> | null = null;
    for (const block of text.split(/\r?\n\r?\n/u)) {
      const data = block
        .split(/\r?\n/u)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data) {
        continue;
      }
      try {
        const parsed = JSON.parse(data) as unknown;
        if (typeof parsed === "object" && parsed !== null) {
          const record = parsed as Record<string, unknown>;
          if (expectedId !== undefined && record.id === expectedId) {
            return record;
          }
          fallback = record;
        }
      } catch {
        // Ignore heartbeat or non-JSON SSE data.
      }
    }
    return fallback;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function mcpPost(
  fetchImpl: FetchImpl,
  session: McpSession,
  payload: Record<string, unknown>,
): Promise<McpResponse> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (session.sessionId) {
    headers["mcp-session-id"] = session.sessionId;
  }
  const res = await httpFetch(fetchImpl, UALA_MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const sessionId = res.headers.get("mcp-session-id") ?? session.sessionId;
  if (sessionId) {
    session.sessionId = sessionId;
  }
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function extractToolResult(
  message: Record<string, unknown>,
): unknown {
  const result = message.result as Record<string, unknown> | undefined;
  if (!result) {
    const error = message.error as Record<string, unknown> | undefined;
    if (error) {
      throw new UalaError(
        `Ualá MCP devolvió un error: ${String(error.message ?? "desconocido")}`,
      );
    }
    throw new UalaError("Respuesta MCP de Ualá sin result.");
  }
  const content = Array.isArray(result.content)
    ? (result.content as Array<Record<string, unknown>>)
    : [];
  const textParts = content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text));
  if (result.isError === true) {
    throw new UalaError(
      `Ualá MCP: ${textParts.join(" ").slice(0, 500) || "la tool falló"}`,
    );
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }
  if (textParts.length === 1) {
    const text = textParts[0] ?? "";
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if (textParts.length > 1) {
    return textParts;
  }
  return null;
}

async function runWithMcpToken<T>(
  principalId: string,
  fn: (session: McpSession) => Promise<T>,
  fetchImpl: FetchImpl,
): Promise<T> {
  let tokenInfo = await getValidAccessToken(principalId, { fetchImpl });
  const attempt = async (token: string): Promise<T> => {
    const session: McpSession = { sessionId: null, token };
    const init = await mcpPost(fetchImpl, session, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "nook", version: "0.1.0" },
      },
    });
    if (init.status === 401) {
      throw new UalaUnauthorizedError();
    }
    if (init.status !== 200) {
      throw new UalaError(
        `Ualá MCP initialize respondió ${init.status}: ${init.text.slice(0, 300)}`,
      );
    }
    await mcpPost(fetchImpl, session, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    return await fn(session);
  };
  try {
    return await attempt(tokenInfo.accessToken);
  } catch (err) {
    if (!(err instanceof UalaUnauthorizedError)) {
      throw err;
    }
    tokenInfo = await getValidAccessToken(principalId, {
      forceRefresh: true,
      fetchImpl,
    });
    try {
      return await attempt(tokenInfo.accessToken);
    } catch (retryErr) {
      if (retryErr instanceof UalaUnauthorizedError) {
        markConnectionReauth(principalId, "token rechazado por Ualá MCP");
        throw new UalaReauthRequiredError(
          principalId,
          "token rechazado por Ualá MCP",
        );
      }
      throw retryErr;
    }
  }
}

export async function callUalaTool<T = unknown>(
  principalId: string,
  toolName: string,
  args: Record<string, unknown> = {},
  options: { fetchImpl?: FetchImpl } = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  return await runWithMcpToken(
    principalId,
    async (session) => {
      const res = await mcpPost(fetchImpl, session, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      if (res.status === 401) {
        throw new UalaUnauthorizedError();
      }
      if (res.status !== 200) {
        throw new UalaError(
          `Ualá MCP ${toolName} respondió ${res.status}: ${res.text.slice(0, 300)}`,
        );
      }
      const message = parseJsonRpc(
        res.text,
        res.headers.get("content-type") ?? "",
        2,
      );
      if (!message) {
        throw new UalaError(`Respuesta MCP inválida de Ualá en ${toolName}.`);
      }
      return extractToolResult(message) as T;
    },
    fetchImpl,
  );
}

export async function listUalaTools(
  principalId: string,
  options: { fetchImpl?: FetchImpl } = {},
): Promise<Array<{ name: string; description?: string }>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  return await runWithMcpToken(
    principalId,
    async (session) => {
      const res = await mcpPost(fetchImpl, session, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      if (res.status === 401) {
        throw new UalaUnauthorizedError();
      }
      if (res.status !== 200) {
        throw new UalaError(
          `Ualá MCP tools/list respondió ${res.status}: ${res.text.slice(0, 300)}`,
        );
      }
      const message = parseJsonRpc(
        res.text,
        res.headers.get("content-type") ?? "",
        2,
      );
      const result = message?.result as Record<string, unknown> | undefined;
      const tools = Array.isArray(result?.tools)
        ? (result.tools as Array<Record<string, unknown>>)
        : [];
      return tools.map((tool) => ({
        name: String(tool.name),
        description:
          typeof tool.description === "string" ? tool.description : undefined,
      }));
    },
    fetchImpl,
  );
}
