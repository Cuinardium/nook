import crypto from "node:crypto";
import { z } from "zod";
import type { UalaMovement, UalaSource } from "./contracts.ts";
import { UalaError } from "./errors.ts";

/**
 * How Ualá's tool responses are read. Confirmed on the real server: the
 * `transactions` envelope, newest first, the states PROCESSED, CREATED and
 * CANCELED, and the fields of an ARS account row: transaction_id, date (UTC),
 * amount (positive), currency, operation_type, status, type, title, subtitle.
 * UNVERIFIED: credit card and USD rows. The constants below are all to adjust.
 *
 * Issues and errors go to logs and nook.db, so they name fields and types but
 * never values. The one exception is the name of an unknown state.
 */

/** Keys that may hold the list of movements. */
const LIST_KEYS = [
  "transactions",
  "movimientos",
  "movements",
  "items",
  "results",
  "data",
  "result",
] as const;

/** The list may sit directly under a list key or one object deeper. */
const MAX_ENVELOPE_DEPTH = 2;

/**
 * Accepted names per field, matched case-insensitively; the first one present
 * wins. Reordering them changes the keys of movements without id.
 */
const FIELD_ALIASES = {
  id: [
    "id",
    "transaction_id",
    "transactionid",
    "movimiento_id",
    "movimientoid",
    "operation_id",
  ],
  date: [
    "fecha",
    "date",
    "created_at",
    "createdat",
    "fecha_operacion",
    "fechaoperacion",
  ],
  amount: ["monto", "amount", "importe", "value"],
  currency: ["moneda", "currency"],
  direction: ["operation_type", "sentido", "direction"],
  state: ["estado", "status", "state"],
  type: ["tipo", "type"],
  title: ["titulo", "título", "title", "nombre", "merchant"],
  detail: ["subtitle", "detalle", "detail", "description", "descripcion", "descripción"],
} as const;

/** Only these states are delivered. PROCESSED is the one Ualá documents. */
const FINAL_STATES: ReadonlySet<string> = new Set([
  "PROCESSED",
  "PROCESADO",
  "PROCESADA",
  "COMPLETED",
  "COMPLETADO",
  "COMPLETADA",
]);

/** Skipped quietly; the movement is picked up if it later becomes final. */
const SKIPPED_STATES: ReadonlySet<string> = new Set([
  "CREATED",
  "PENDING",
  "PENDIENTE",
  "CANCELED",
  "CANCELLED",
  "CANCELADO",
  "CANCELADA",
  "REJECTED",
  "RECHAZADO",
  "RECHAZADA",
  "FAILED",
  "FALLIDO",
  "FALLIDA",
]);

export type ParsedMovement = UalaMovement & {
  /**
   * `unknown` covers both an unlisted state and a missing one: neither proves
   * the movement is final, so both are surfaced instead of delivered.
   */
  finality: "final" | "skipped" | "unknown";
  /** Key of the first identical row when this one is a repeat without id. */
  repeatOf: string | null;
};

export type ParsedResponse = {
  /** Rows received, including invalid ones. */
  rowCount: number;
  /** Valid rows, in response order. */
  movements: ParsedMovement[];
  issues: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  return Array.isArray(value) ? "array" : typeof value;
}

/** Field names only; anything that does not look like one could be data. */
function describeShape(value: unknown): string {
  if (!isRecord(value)) {
    return typeName(value);
  }
  const names = Object.keys(value)
    .filter((key) => /^[a-z_]\w{0,39}$/iu.test(key))
    .slice(0, 10);
  return `object con claves [${names.join(", ")}]`;
}

/**
 * Finds the list of rows. Anything but exactly one recognized list throws, so
 * a format change can never pass for "no movements".
 */
function extractRows(raw: unknown): unknown[] {
  let current = raw;
  for (let depth = 0; depth <= MAX_ENVELOPE_DEPTH; depth += 1) {
    if (Array.isArray(current)) {
      return current;
    }
    if (!isRecord(current)) {
      break;
    }
    const record = current;
    const present = LIST_KEYS.filter((key) => record[key] !== undefined);
    const [key] = present;
    if (key === undefined || present.length > 1) {
      break;
    }
    current = record[key];
  }
  throw new UalaError(
    `Formato de respuesta de Ualá no reconocido: ${describeShape(raw)}.`,
  );
}

/** Expands the exponent JavaScript prints for very large or small numbers. */
function numberToDecimal(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/u.exec(text);
  if (!match) {
    return text;
  }
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  if (point <= 0) {
    return `${sign}0.${"0".repeat(-point)}${digits}`;
  }
  if (point >= digits.length) {
    return sign + digits.padEnd(point, "0");
  }
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

const amountSchema = z.union(
  [
    // z.number() already rejects NaN and Infinity.
    z.number().transform(numberToDecimal),
    z
      .string()
      .trim()
      .max(40)
      .regex(/^-?\d+(?:\.\d+)?$/u)
      // "4.500" is 4500 in Spanish notation and 4.5 in JSON: do not guess.
      .refine((text) => !/^-?[1-9]\d{0,2}(?:\.\d{3})+$/u.test(text)),
  ],
  { error: "se esperaba un número o un decimal sin ambigüedad" },
);

/** Descriptive fields: an unexpected type is not worth losing the movement. */
const optionalText = z.unknown().transform((value) => {
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return typeof value === "string" ? value.trim() || null : null;
});

const rowSchema = z.object({
  // Integers past 2^53 were already rounded by JSON.parse and could collide.
  id: z
    .union([z.string().trim(), z.number().int().transform(String)], {
      error: "se esperaba un string o un entero seguro",
    })
    .optional(),
  date: z
    .string({ error: "se esperaba un string" })
    .trim()
    .min(1, { error: "está vacío" }),
  amount: amountSchema,
  currency: optionalText,
  direction: optionalText,
  state: optionalText,
  type: optionalText,
  title: optionalText,
  detail: optionalText,
});

function pick(
  record: Record<string, unknown>,
  aliases: readonly string[],
): unknown {
  const byName = new Map(
    Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return aliases
    .map((alias) => byName.get(alias))
    .find((value) => value !== undefined && value !== null);
}

function hash(parts: readonly unknown[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * Value of the journal tag. Checking ARS keeps Ualá's id, as entries already
 * in the journals do. The other sources get a prefix, because nothing
 * says ids are unique across them. Ids that could break an hledger tag, or
 * pass for a prefixed one, are hashed.
 */
function toUalaId(source: UalaSource, id: string): string {
  const safe =
    /^[a-z\d][\w.-]{0,63}$/iu.test(id) && !/^(?:usd|card)-/iu.test(id);
  const base = safe ? id : hash([source, id]).slice(0, 32);
  if (source === "checking:ARS") {
    return base;
  }
  return `${source === "checking:USD" ? "usd" : "card"}-${base}`;
}

function finalityOf(state: string | null): ParsedMovement["finality"] {
  const name = state?.toUpperCase() ?? "";
  if (FINAL_STATES.has(name)) {
    return "final";
  }
  return SKIPPED_STATES.has(name) ? "skipped" : "unknown";
}

type ParsedRow = { movement: ParsedMovement; hasId: boolean };

function parseRow(row: unknown, source: UalaSource): ParsedRow | string[] {
  if (!isRecord(row)) {
    return [`fila inválida: se esperaba un object y llegó ${typeName(row)}`];
  }
  const rawAmount = pick(row, FIELD_ALIASES.amount);
  let amount = rawAmount;
  let currency = pick(row, FIELD_ALIASES.currency);
  if (isRecord(rawAmount)) {
    amount = pick(rawAmount, FIELD_ALIASES.amount);
    currency = pick(rawAmount, FIELD_ALIASES.currency) ?? currency;
  }
  const parsed = rowSchema.safeParse({
    id: pick(row, FIELD_ALIASES.id),
    date: pick(row, FIELD_ALIASES.date),
    amount,
    currency,
    direction: pick(row, FIELD_ALIASES.direction),
    state: pick(row, FIELD_ALIASES.state),
    type: pick(row, FIELD_ALIASES.type),
    title: pick(row, FIELD_ALIASES.title),
    detail: pick(row, FIELD_ALIASES.detail),
  });
  if (!parsed.success) {
    const received: Record<string, unknown> = {
      id: pick(row, FIELD_ALIASES.id),
      date: pick(row, FIELD_ALIASES.date),
      amount,
    };
    return parsed.error.issues.map((issue) => {
      const field = String(issue.path[0]);
      return `fila inválida: ${field} ${issue.message} (llegó ${typeName(received[field])})`;
    });
  }
  const { id, ...fields } = parsed.data;
  fields.direction = fields.direction?.toUpperCase() ?? null;
  const movement = {
    ...fields,
    source,
    currency:
      fields.currency ?? (source === "checking:USD" ? "USD" : "ARS"),
    finality: finalityOf(fields.state),
    repeatOf: null,
  };
  if (id) {
    return {
      movement: { ...movement, key: id, ualaId: toUalaId(source, id) },
      hasId: true,
    };
  }
  // Same recipe as the first version, raw amount included: keys already in
  // deployed databases must keep matching.
  const key = hash([
    source,
    movement.date,
    amount,
    movement.currency,
    movement.direction,
    movement.state,
    movement.type,
    movement.title,
    movement.detail,
  ]).slice(0, 24);
  return { movement: { ...movement, key, ualaId: key }, hasId: false };
}

/**
 * Tells identical rows without id apart by occurrence. Counting starts at the
 * oldest row (the last one, as Ualá lists newest first), so a new twin on top
 * gets the next number and the others keep theirs. The date is part of the
 * hash, so numbering only shifts if the window cuts through identical rows
 * of the same date; a new twin arriving right then is missed.
 */
function numberRepeats(rows: readonly ParsedRow[]): ParsedMovement[] {
  const counts = new Map<string, number>();
  return [...rows]
    .reverse()
    .map(({ movement, hasId }) => {
      if (hasId) {
        return movement;
      }
      const occurrence = counts.get(movement.key) ?? 0;
      counts.set(movement.key, occurrence + 1);
      if (occurrence === 0) {
        return movement;
      }
      // Hashed again rather than suffixed, so no id is a prefix of another.
      const key = hash([movement.key, occurrence]).slice(0, 24);
      return { ...movement, key, ualaId: key, repeatOf: movement.key };
    })
    .reverse();
}

function summarize(messages: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const message of messages) {
    counts.set(message, (counts.get(message) ?? 0) + 1);
  }
  return [...counts]
    .slice(0, 10)
    .map(([message, count]) => `${message} [${count}]`);
}

function describeState(state: string | null): string {
  if (state === null) {
    return "movimiento sin estado, no se entrega";
  }
  const name = state.replace(/[\p{C}\p{Z}]+/gu, " ").slice(0, 40);
  return `estado desconocido "${name}", no se entrega`;
}

/**
 * Reads one tool response. Throws when the envelope is unknown or when no row
 * could be understood; a partly understood response reports `issues`.
 */
export function parseMovements(
  raw: unknown,
  source: UalaSource,
): ParsedResponse {
  const rows = extractRows(raw);
  const problems: string[] = [];
  const valid: ParsedRow[] = [];
  for (const row of rows) {
    const parsed = parseRow(row, source);
    if (Array.isArray(parsed)) {
      problems.push(...parsed);
    } else {
      valid.push(parsed);
    }
  }
  // An id may repeat with another state (pending, then final), but two final
  // rows that differ in content mean the id is not one per movement.
  const finalById = new Map<string, string>();
  for (const { movement, hasId } of valid) {
    if (!hasId || movement.finality !== "final") {
      continue;
    }
    const { amount, currency, direction } = movement;
    const content = JSON.stringify([amount, currency, direction]);
    const previous = finalById.get(movement.key);
    if (previous !== undefined && previous !== content) {
      problems.push("id repetido con importes distintos, solo se entrega uno");
    }
    finalById.set(movement.key, previous ?? content);
  }
  const movements = numberRepeats(valid);
  for (const movement of movements) {
    if (movement.finality === "unknown") {
      problems.push(describeState(movement.state));
    }
  }
  const issues = summarize(problems);
  if (
    rows.length > 0 &&
    movements.every((movement) => movement.finality === "unknown")
  ) {
    throw new UalaError(
      `No se pudo interpretar ningún movimiento de Ualá: ${issues.join("; ")}`,
    );
  }
  return { rowCount: rows.length, movements, issues };
}

/** Milliseconds, or null when the format is not ISO or dd/mm/yyyy. */
export function movementTime(date: string | null): number | null {
  if (!date) {
    return null;
  }
  // Date.parse would read 03/04/2026 as March 4th.
  const local = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/u.exec(date);
  if (local) {
    const [, day, month, year] = local;
    return Date.UTC(Number(year), Number(month) - 1, Number(day));
  }
  const time = /^\d{4}-\d{2}-\d{2}/u.test(date)
    ? Date.parse(date)
    : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

/**
 * Date as the user lived it. Ualá sends UTC, where an evening purchase in
 * Argentina already belongs to the next day. Other formats are left alone.
 */
export function localDate(date: string | null): string | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/u.test(date)) {
    return date;
  }
  const time = Date.parse(date);
  // sv-SE prints ISO order: 2026-12-24 20:39.
  return Number.isFinite(time)
    ? new Intl.DateTimeFormat("sv-SE", {
        timeZone: process.env.NOOK_TIMEZONE ?? "America/Argentina/Buenos_Aires",
        dateStyle: "short",
        timeStyle: "short",
      }).format(time)
    : date;
}

/** Oldest first; movements without a readable date go last. */
export function compareByDate(
  a: { date: string | null },
  b: { date: string | null },
): number {
  const left = movementTime(a.date);
  const right = movementTime(b.date);
  if (left === null || right === null) {
    return Number(left === null) - Number(right === null);
  }
  return left - right;
}
