import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { UalaCallTool } from "./sync.ts";

const dir = mkdtempSync(join(tmpdir(), "nook-uala-sync-"));
process.env.NOOK_DB_PATH = join(dir, "nook.db");
process.env.NOOK_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");

const {
  buildUalaCronPrompt,
  detectNewUalaTransactions,
  ualaBatchIdempotencyKey,
} = await import("./sync.ts");
const { recordSeenKeys } = await import("./movement-store.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

type Row = Record<string, unknown>;

describe("uala detection", () => {
  const checkingResponse: Row[] = [
    {
      id: "tx-new",
      fecha: "2026-12-24",
      monto: 4500,
      moneda: "ARS",
      sentido: "DEBIT",
      estado: "PROCESSED",
      tipo: "COMPRA",
      titulo: "Café",
      detalle: "Café de especialidad",
      source: "checking:ARS",
    },
    {
      id: "tx-pending",
      fecha: "2026-12-24",
      monto: 1000,
      moneda: "ARS",
      sentido: "DEBIT",
      estado: "CREATED",
      titulo: "Pendiente",
    },
    {
      id: "tx-canceled",
      fecha: "2026-12-24",
      monto: 2000,
      moneda: "ARS",
      sentido: "DEBIT",
      estado: "CANCELED",
      titulo: "Cancelado",
    },
    {
      id: "tx-baseline",
      fecha: "2026-12-20",
      monto: 100,
      moneda: "ARS",
      sentido: "CREDIT",
      estado: "PROCESSED",
      titulo: "Existente",
    },
  ];

  const cardResponse: Row[] = [
    {
      id: "card-new",
      date: "2026-12-23",
      amount: 8000,
      currency: "ARS",
      direction: "DEBIT",
      status: "PROCESSED",
      type: "PURCHASE",
      title: "Supermercado",
      detail: "Compra en cuotas",
    },
  ];

  function fakeCallTool(responses: Record<string, Row[]>): UalaCallTool {
    return async (_principal, toolName, args) => {
      if (toolName === "get_recent_transactions") {
        const currency = String(args?.currency ?? "ARS");
        if (currency === "USD") {
          throw new Error("no tenés caja de ahorro en dólares");
        }
        return { transactions: responses["checking:ARS"] ?? [] };
      }
      if (toolName === "get_credit_card_transactions") {
        return { transactions: responses.credit_card ?? [] };
      }
      throw new Error(`unexpected tool ${toolName}`);
    };
  }

  it("bootstraps a baseline, then reports only new final movements", async () => {
    const responses: Record<string, Row[]> = {
      "checking:ARS": [checkingResponse[3] as Row],
      credit_card: [],
    };
    const first = await detectNewUalaTransactions("detect-user", {
      callTool: fakeCallTool(responses),
    });
    assert.equal(first.newTransactions.length, 0);
    const bySource = Object.fromEntries(
      first.sources.map((source) => [source.source, source]),
    );
    assert.equal(bySource["checking:ARS"]?.initialized, false);
    assert.equal(bySource.credit_card?.initialized, false);
    assert.equal(bySource["checking:USD"]?.error !== undefined, true);

    responses["checking:ARS"] = checkingResponse;
    responses.credit_card = cardResponse;
    const second = await detectNewUalaTransactions("detect-user", {
      callTool: fakeCallTool(responses),
    });
    assert.deepEqual(
      second.newTransactions.map((tx) => tx.id),
      ["tx-new", "card-new"],
    );
    assert.equal(
      second.newTransactions.find((tx) => tx.id === "card-new")?.currency,
      "ARS",
    );
    assert.equal(
      second.newTransactions.find((tx) => tx.id === "tx-new")?.amount,
      4500,
    );

    for (const tx of second.newTransactions) {
      recordSeenKeys("detect-user", tx.source, [tx.key]);
    }
    const third = await detectNewUalaTransactions("detect-user", {
      callTool: fakeCallTool(responses),
    });
    assert.equal(third.newTransactions.length, 0);
  });

  it("treats a missing credit card resource (404) as an empty source", async () => {
    const result = await detectNewUalaTransactions("no-card-user", {
      callTool: async (_principal, toolName) => {
        if (toolName === "get_credit_card_transactions") {
          throw new Error(
            "Ualá MCP: La operación falló (HTTP 404): El servicio de movimientos de tarjeta de crédito no encontró el recurso.",
          );
        }
        return { transactions: [] };
      },
    });
    const card = result.sources.find((s) => s.source === "credit_card");
    assert.ok(card);
    assert.equal(card.error, undefined);
    assert.equal(card.fetched, 0);
  });

  it("builds a cron prompt with dedupe instructions and stable batch key", async () => {
    const result = await detectNewUalaTransactions("prompt-user", {
      callTool: fakeCallTool({
        "checking:ARS": [
          {
            id: "old",
            fecha: "2026-12-01",
            monto: 10,
            estado: "PROCESSED",
          },
        ],
        credit_card: [],
      }),
    });
    assert.equal(result.newTransactions.length, 0);
    const prompt = buildUalaCronPrompt([
      {
        source: "checking:ARS",
        key: "k1",
        id: "k1",
        date: "2026-12-24",
        amount: 4500,
        currency: "ARS",
        direction: "DEBIT",
        state: "PROCESSED",
        type: "COMPRA",
        title: "Café",
        detail: null,
      },
    ]);
    assert.match(prompt, /^\[Aviso automático de Ualá\]/);
    assert.match(prompt, /uala-id/);
    assert.match(prompt, /sin commitear ni pushear/);
    const key1 = ualaBatchIdempotencyKey("ana", [
      {
        source: "checking:ARS",
        key: "b",
        id: "b",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
      {
        source: "checking:ARS",
        key: "a",
        id: "a",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
    ]);
    const key2 = ualaBatchIdempotencyKey("ana", [
      {
        source: "checking:ARS",
        key: "a",
        id: "a",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
      {
        source: "checking:ARS",
        key: "b",
        id: "b",
        date: null,
        amount: 1,
        currency: "ARS",
        direction: null,
        state: null,
        type: null,
        title: null,
        detail: null,
      },
    ]);
    assert.equal(key1, key2);
  });
});
