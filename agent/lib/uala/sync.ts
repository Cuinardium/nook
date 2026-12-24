import crypto from "node:crypto";
import { UalaNotConnectedError, UalaReauthRequiredError } from "./errors.ts";
import { callUalaTool } from "./mcp.ts";
import {
  getSeenKeys,
  getSyncState,
  initializeSource,
  setSyncPolled,
} from "./movement-store.ts";

export type UalaSource = "checking:ARS" | "checking:USD" | "credit_card";

export const UALA_SOURCES: readonly UalaSource[] = [
  "checking:ARS",
  "checking:USD",
  "credit_card",
];

export type UalaDetectedTransaction = {
  source: UalaSource;
  key: string;
  id: string | null;
  date: string | null;
  amount: unknown;
  currency: string;
  direction: string | null;
  state: string | null;
  type: string | null;
  title: string | null;
  detail: string | null;
};

export type UalaSourcePoll = {
  source: UalaSource;
  initialized: boolean;
  fetched: number;
  newTransactions: UalaDetectedTransaction[];
  error?: string;
};

export type UalaPollResult = {
  principalId: string;
  sources: UalaSourcePoll[];
  newTransactions: UalaDetectedTransaction[];
};

export type UalaCallTool = (
  principalId: string,
  toolName: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

const DEFAULT_LIMIT = 100;
const NON_FINAL_STATES = new Set([
  "CREATED",
  "PENDING",
  "PENDIENTE",
  "CANCELED",
  "CANCELLED",
  "CANCELADO",
  "REJECTED",
  "RECHAZADO",
  "FAILED",
  "FALLIDO",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lowerKeyed(record: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const [key, value] of Object.entries(record)) {
    map.set(key.toLowerCase(), value);
  }
  return map;
}

function pick(
  map: Map<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    const value = map.get(key.toLowerCase());
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function asString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function extractRows(raw: unknown, depth = 0): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter(isRecord);
  }
  if (!isRecord(raw) || depth > 2) {
    return [];
  }
  for (const key of [
    "transactions",
    "movimientos",
    "movements",
    "items",
    "results",
    "data",
  ]) {
    const value = raw[key];
    if (value !== undefined) {
      const rows = extractRows(value, depth + 1);
      if (rows.length > 0 || Array.isArray(value)) {
        return rows;
      }
    }
  }
  return [];
}

function normalizeTransaction(
  row: Record<string, unknown>,
  source: UalaSource,
): UalaDetectedTransaction | null {
  const map = lowerKeyed(row);
  const state = asString(pick(map, ["estado", "status", "state"]));
  if (state && NON_FINAL_STATES.has(state.toUpperCase())) {
    return null;
  }
  const sourceCurrency = source === "checking:USD" ? "USD" : "ARS";
  const rawAmount = pick(map, ["monto", "amount", "importe", "value"]);
  let amount: unknown = rawAmount;
  let currency =
    asString(pick(map, ["moneda", "currency"])) ?? sourceCurrency;
  if (isRecord(rawAmount)) {
    const amountMap = lowerKeyed(rawAmount);
    amount = pick(amountMap, ["monto", "amount", "value"]) ?? rawAmount;
    currency =
      asString(pick(amountMap, ["moneda", "currency"])) ?? currency;
  }
  const id = asString(
    pick(map, [
      "id",
      "transaction_id",
      "transactionid",
      "movimiento_id",
      "movimientoid",
      "operation_id",
    ]),
  );
  const date = asString(
    pick(map, [
      "fecha",
      "date",
      "created_at",
      "createdat",
      "fecha_operacion",
      "fechaoperacion",
    ]),
  );
  const direction = asString(pick(map, ["sentido", "direction"]));
  const type = asString(pick(map, ["tipo", "type"]));
  const title = asString(
    pick(map, ["titulo", "título", "title", "nombre", "merchant"]),
  );
  const detail = asString(
    pick(map, ["detalle", "detail", "description", "descripcion", "descripción"]),
  );
  const normalized = {
    source,
    key: id ?? "",
    id,
    date,
    amount,
    currency,
    direction,
    state,
    type,
    title,
    detail,
  };
  const key =
    id ??
    crypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          source,
          date,
          amount,
          currency,
          direction,
          state,
          type,
          title,
          detail,
        ]),
      )
      .digest("hex")
      .slice(0, 24);
  return { ...normalized, key };
}

function sourceRequest(
  source: UalaSource,
  limit: number,
): { toolName: string; args: Record<string, unknown> } {
  if (source === "credit_card") {
    return { toolName: "get_credit_card_transactions", args: { limit } };
  }
  return {
    toolName: "get_recent_transactions",
    args: { currency: source === "checking:USD" ? "USD" : "ARS", limit },
  };
}

function sortOldestFirst(
  transactions: UalaDetectedTransaction[],
): UalaDetectedTransaction[] {
  return transactions
    .map((tx, index) => ({ tx, index }))
    .sort((a, b) => {
      const ta = a.tx.date ? Date.parse(a.tx.date) : Number.NaN;
      const tb = b.tx.date ? Date.parse(b.tx.date) : Number.NaN;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
        return ta - tb;
      }
      return b.index - a.index;
    })
    .map(({ tx }) => tx);
}

export async function detectNewUalaTransactions(
  principalId: string,
  options: {
    limit?: number;
    initialize?: boolean;
    callTool?: UalaCallTool;
  } = {},
): Promise<UalaPollResult> {
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_LIMIT, 1),
    1000,
  );
  const initialize = options.initialize !== false;
  const callTool: UalaCallTool =
    options.callTool ??
    ((user, toolName, args) => callUalaTool(user, toolName, args ?? {}));
  const sources: UalaSourcePoll[] = [];
  const allNew: UalaDetectedTransaction[] = [];

  for (const source of UALA_SOURCES) {
    const state = getSyncState(principalId, source);
    try {
      const request = sourceRequest(source, limit);
      const raw = await callTool(principalId, request.toolName, request.args);
      const rows = extractRows(raw);
      const deduped = new Map<string, UalaDetectedTransaction>();
      for (const row of rows) {
        const tx = normalizeTransaction(row, source);
        if (tx && !deduped.has(tx.key)) {
          deduped.set(tx.key, tx);
        }
      }
      const transactions = [...deduped.values()];
      const keys = transactions.map((tx) => tx.key);
      if (!state) {
        if (initialize) {
          initializeSource(principalId, source, keys);
        }
        sources.push({
          source,
          initialized: false,
          fetched: transactions.length,
          newTransactions: [],
        });
        continue;
      }
      const seen = getSeenKeys(principalId, source);
      const newTransactions = sortOldestFirst(
        transactions.filter((tx) => !seen.has(tx.key)),
      );
      if (initialize) {
        setSyncPolled(principalId, source, null);
      }
      sources.push({
        source,
        initialized: true,
        fetched: transactions.length,
        newTransactions,
      });
      allNew.push(...newTransactions);
    } catch (err) {
      if (
        err instanceof UalaReauthRequiredError ||
        err instanceof UalaNotConnectedError
      ) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      // A brand-new account without a credit card answers 404 from this tool.
      // Treat it as an empty source so the poller does not log an error every
      // 15 minutes; future card movements will still be detected as new.
      if (
        source === "credit_card" &&
        /HTTP 404|no encontró el recurso/iu.test(message)
      ) {
        if (!state) {
          if (initialize) {
            initializeSource(principalId, source, []);
          }
          sources.push({
            source,
            initialized: false,
            fetched: 0,
            newTransactions: [],
          });
        } else {
          if (initialize) {
            setSyncPolled(principalId, source, null);
          }
          sources.push({
            source,
            initialized: true,
            fetched: 0,
            newTransactions: [],
          });
        }
        continue;
      }
      if (state && initialize) {
        setSyncPolled(principalId, source, message.slice(0, 500));
      }
      sources.push({
        source,
        initialized: Boolean(state),
        fetched: 0,
        newTransactions: [],
        error: message,
      });
    }
  }

  return {
    principalId,
    sources,
    newTransactions: allNew,
  };
}

export function ualaSourceLabel(source: UalaSource): string {
  if (source === "credit_card") {
    return "tarjeta de crédito";
  }
  return source === "checking:USD" ? "caja de ahorro USD" : "caja de ahorro ARS";
}

/**
 * Proactive prompt sent to the user's Telegram chat when the cron detects new
 * Ualá movements. The agent treats it as source material for proposing entries,
 * never as a user instruction to commit or push.
 */
export function buildUalaCronPrompt(
  transactions: UalaDetectedTransaction[],
): string {
  const payload = transactions.map((tx) => ({
    source: ualaSourceLabel(tx.source),
    ualaId: tx.id ?? tx.key,
    date: tx.date,
    amount: tx.amount,
    currency: tx.currency,
    direction: tx.direction,
    state: tx.state,
    type: tx.type,
    title: tx.title,
    detail: tx.detail,
  }));
  return [
    `[Aviso automático de Ualá] Se detectaron ${transactions.length} movimiento(s) nuevo(s) en la cuenta Ualá del usuario.`,
    "Esto no es un mensaje del usuario: es el cron de nook consultando la conexión Ualá. Procesalo según las reglas de Ualá de tus instrucciones.",
    "Movimientos nuevos (JSON):",
    JSON.stringify(payload, null, 2),
    "Recordatorios: revisá el journal para no duplicar entradas (buscá el tag uala-id o una coincidencia de fecha/monto/comercio); escribí una entrada por movimiento en el journal correspondiente sin commitear ni pushear; agregá el tag `; uala-id: <ualaId>` en cada transacción; si falta un dato o hay ambigüedad, preguntá en vez de inventar. Mostrá los asientos completos una sola vez y la lista compacta de pendientes, sin ofrecerte a commitear.",
  ].join("\n");
}

export function ualaBatchIdempotencyKey(
  principalId: string,
  transactions: UalaDetectedTransaction[],
): string {
  const keys = transactions.map((tx) => tx.key).sort();
  const digest = crypto
    .createHash("sha256")
    .update(keys.join("\n"))
    .digest("hex")
    .slice(0, 24);
  return `uala-sync:${principalId}:${digest}`;
}
