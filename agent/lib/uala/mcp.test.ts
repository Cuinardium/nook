import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { fetchVia, listen, METADATA } from "./testing.ts";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-mcp-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");

const store = await import("./connection-store.ts");
const { UalaError, UalaReauthRequiredError, UalaToolError } = await import(
  "./errors.ts"
);
const { callUalaTool, withUalaSession } = await import("./mcp.ts");

type Rpc = {
  id?: number;
  method: string;
  params?: { protocolVersion?: string };
};
type Seen = { http: string; rpc: string; headers: IncomingHttpHeaders };

let seen: Seen[] = [];
let validTokens = new Set<string>();
let refreshes = 0;
let otherPaths: string[] = [];
/** Answers tools/call; replaced by each test. */
let onCall: (res: ServerResponse, rpc: Rpc) => void;

const TOOL_OK = {
  content: [{ type: "text", text: '{"from":"text"}' }],
  structuredContent: { from: "structured" },
};

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function answer(result: unknown): typeof onCall {
  return (res, rpc) => sendJson(res, { jsonrpc: "2.0", id: rpc.id, result });
}

const server = await listen((req, res, body) => {
  if (req.url === "/token") {
    refreshes += 1;
    sendJson(res, {
      access_token: `access-${refreshes}`,
      refresh_token: `refresh-${refreshes}`,
      token_type: "Bearer",
      expires_in: 3600,
    });
    return;
  }
  if (req.url !== "/mcp") {
    otherPaths.push(req.url ?? "");
    sendJson(res, METADATA);
    return;
  }
  const rpc: Rpc = body ? JSON.parse(body) : { method: "" };
  seen.push({ http: req.method ?? "", rpc: rpc.method, headers: req.headers });
  const token = req.headers.authorization?.replace("Bearer ", "") ?? "";
  if (!validTokens.has(token)) {
    sendJson(res, { error: "invalid_token" }, 401);
  } else if (rpc.method === "initialize") {
    res.setHeader("mcp-session-id", "session-1");
    answer({
      protocolVersion: rpc.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fake", version: "1" },
    })(res, rpc);
  } else if (rpc.method === "tools/call") {
    onCall(res, rpc);
  } else {
    res.writeHead(req.method === "DELETE" ? 200 : 202).end();
  }
});
const fetchImpl = fetchVia(server.port);

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  otherPaths = [];
  refreshes = 0;
  validTokens = new Set(["access-0"]);
  onCall = answer(TOOL_OK);
  store.saveOAuthClient({
    clientId: "c",
    redirectUri: "https://cb.example/",
    clientSecret: null,
    scope: "accounts:read cards:read",
  });
  store.saveConnection({
    principalId: "ana",
    clientId: "c",
    redirectUri: "https://cb.example/",
    accessToken: "access-0",
    refreshToken: "refresh-0",
    scope: "accounts:read cards:read",
    expiresAt: Date.now() + 3_600_000,
  });
});
afterEach(() => {
  // Every session that was opened is closed, whatever happened inside.
  const opened = seen.some(({ rpc }) => rpc === "tools/call");
  assert.equal(seen.filter(({ http }) => http === "DELETE").length, opened ? 1 : 0);
});

const rpcs = () => seen.filter(({ rpc }) => rpc).map(({ rpc }) => rpc);

describe("uala mcp session", () => {
  it("uses one session, with its headers, for every call", async () => {
    const results = await withUalaSession(
      "ana",
      async (callTool) => [
        await callTool("get_balance"),
        await callTool("get_recent_transactions", { limit: 1 }),
      ],
      { fetchImpl },
    );
    assert.deepEqual(results, [{ from: "structured" }, { from: "structured" }]);
    assert.deepEqual(rpcs(), [
      "initialize",
      "notifications/initialized",
      "tools/call",
      "tools/call",
    ]);
    for (const { http, headers } of seen.slice(1)) {
      assert.notEqual(http, "GET");
      assert.equal(headers["mcp-session-id"], "session-1");
      assert.match(String(headers["mcp-protocol-version"]), /^\d{4}-\d\d-\d\d$/);
    }
  });

  it("reads SSE responses and falls back to JSON text", async () => {
    onCall = (res, rpc) => {
      const result = { content: [{ type: "text", text: '{"ok":true}' }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": heartbeat\n\n");
      res.end(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })}\n\n`,
      );
    };
    assert.deepEqual(await callUalaTool("ana", "get_balance", {}, { fetchImpl }), {
      ok: true,
    });
  });

  it("refreshes once on 401 during the handshake", async () => {
    validTokens = new Set(["access-1"]);
    await callUalaTool("ana", "get_balance", {}, { fetchImpl });
    assert.equal(refreshes, 1);
    assert.equal(store.getConnection("ana")?.accessToken, "access-1");
  });

  it("repeats only the rejected calls, not the whole callback", async () => {
    let runs = 0;
    await withUalaSession(
      "ana",
      async (callTool) => {
        runs += 1;
        await callTool("get_balance");
        validTokens = new Set(["access-1"]);
        await Promise.all([callTool("get_balance"), callTool("get_balance")]);
      },
      { fetchImpl },
    );
    assert.equal(runs, 1);
    assert.equal(refreshes, 1);
    assert.equal(rpcs().filter((rpc) => rpc === "initialize").length, 1);
  });

  it("asks to reconnect when the refreshed token is rejected too", async () => {
    validTokens = new Set();
    await assert.rejects(
      callUalaTool("ana", "get_balance", {}, { fetchImpl }),
      UalaReauthRequiredError,
    );
    assert.equal(refreshes, 1);
    assert.deepEqual(store.listReauthPending(), ["ana"]);
  });

  it("does not ask to reconnect on 403, and leaks no body", async () => {
    onCall = (res) => {
      res.writeHead(403).end("<html>SECRET</html>");
    };
    await assert.rejects(
      callUalaTool("ana", "get_balance", {}, { fetchImpl }),
      (err: unknown) =>
        err instanceof UalaError && /estado 403/.test(err.message) &&
        !err.message.includes("SECRET"),
    );
    assert.equal(refreshes, 0);
    assert.equal(store.hasActiveConnection("ana"), true);
  });

  it("turns isError into an error that keeps only the status", async () => {
    onCall = answer({
      isError: true,
      content: [{ type: "text", text: "HTTP 404: SECRET" }],
    });
    await assert.rejects(
      callUalaTool("ana", "get_credit_card_transactions", {}, { fetchImpl }),
      (err: unknown) =>
        err instanceof UalaToolError && err.status === 404 &&
        /HTTP 404/.test(err.message) && !err.message.includes("SECRET"),
    );
  });

  it("recognizes each tool's own message for a missing account", async () => {
    const CARD =
      "La operación falló (HTTP 404): El servicio de movimientos de tarjeta de crédito no encontró el recurso.";
    const USD =
      "El usuario no tiene abierta una caja de ahorro en dólares, así que no tiene saldo, datos de cuenta ni movimientos en USD. La puede abrir desde la app de Ualá.";
    await withUalaSession(
      "ana",
      async (callTool) => {
        for (const [toolName, text, expected] of [
          ["get_credit_card_transactions", CARD, true],
          ["get_recent_transactions", USD, true],
          ["get_recent_transactions", CARD, false],
          ["get_credit_card_transactions", USD, false],
          ["get_credit_card_transactions", "HTTP 404", false],
          ["get_credit_card_transactions", "HTTP 500: no encontró el recurso", false],
        ] as const) {
          onCall = answer({ isError: true, content: [{ type: "text", text }] });
          await assert.rejects(
            callTool(toolName),
            (err: unknown) =>
              err instanceof UalaToolError && err.missingAccount === expected,
            `${toolName}: ${text}`,
          );
        }
      },
      { fetchImpl },
    );
  });

  it("recognizes the missing USD account, which is not an isError", async () => {
    onCall = answer({
      content: [
        {
          type: "text",
          text: "El usuario no tiene abierta una caja de ahorro en dólares, así que no tiene saldo, datos de cuenta ni movimientos en USD.",
        },
      ],
    });
    await assert.rejects(
      callUalaTool("ana", "get_recent_transactions", {}, { fetchImpl }),
      (err: unknown) => err instanceof UalaToolError && err.missingAccount,
    );
  });

  it("rejects text that is not JSON", async () => {
    onCall = answer({ content: [{ type: "text", text: "SECRET" }] });
    await assert.rejects(
      callUalaTool("ana", "get_balance", {}, { fetchImpl }),
      /respuesta inválida/,
    );
  });

  it("times out when the body never ends", async () => {
    onCall = (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":');
    };
    await assert.rejects(
      callUalaTool("ana", "get_balance", {}, { fetchImpl, timeoutMs: 300 }),
      /tiempo de espera agotado/,
    );
  });

  it("does not follow redirects", async () => {
    onCall = (res) => {
      res.writeHead(307, { location: "/elsewhere" }).end();
    };
    await assert.rejects(
      callUalaTool("ana", "get_balance", {}, { fetchImpl }),
      UalaError,
    );
    assert.deepEqual(otherPaths, []);
  });

  it("refuses tools outside the allowlist without calling Ualá", async () => {
    await assert.rejects(
      callUalaTool("ana", "send_feedback", {}, { fetchImpl }),
      /no está permitida/,
    );
    assert.ok(!rpcs().includes("tools/call"));
    seen = [];
  });
});
