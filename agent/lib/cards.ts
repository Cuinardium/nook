import { z } from "zod";

/**
 * The cards nook shows in Telegram: ledger entries and account balances. The
 * model supplies the data through the `show_entries` and `show_balances` tools;
 * layout, totals, number formats and alignment are decided here. Each card
 * renders to Rich Message HTML and to plain text for the fallback.
 */

const text = (max: number) => z.string().trim().min(1).max(max);
const currency = text(20).describe(
  "Commodity: `$` para pesos, o su código (`USD`, `EUR`, un ticker)",
);

const amountRow = z.object({
  name: text(60).describe("Nombre corto y legible: `BBVA`, `Efectivo USD`"),
  amount: z.number(),
  currency,
});

const entrySchema = z.object({
  date: z.iso.date(),
  description: text(80),
  from: text(40).describe(
    "De dónde sale la plata, en una o dos palabras y sin `:`: `BBVA`, `Efectivo`, `Sueldo`",
  ),
  to: text(40).describe("A dónde va, en una o dos palabras y sin `:`: `Comida`, `Taxi`, `Ualá`"),
  postings: z
    .array(
      z.object({
        account: text(100).describe("Cuenta completa del journal"),
        amount: z.number().describe("Con signo, igual que en el journal"),
        currency,
        cost: text(40)
          .optional()
          .describe("Costo o precio tal cual en el journal: `{$1200}`, `@ $1650`"),
      }),
    )
    .min(2)
    .max(12),
});

export const entriesSchema = z.object({
  entries: z
    .array(entrySchema)
    .min(1)
    .max(25)
    .describe("Las entradas que escribiste ahora, en orden"),
  earlierPending: z
    .array(amountRow)
    .max(40)
    .default([])
    .describe("Entradas de antes que siguen sin pushear; vacío si no hay. En `name` va sólo la descripción, sin la cuenta"),
});

export const balancesSchema = z.object({
  available: z
    .array(amountRow)
    .min(1)
    .max(30)
    .describe("Bancos y efectivo: una fila por cuenta y moneda"),
  groups: z
    .array(
      z.object({
        title: text(40).describe("`Me deben`, `Inversiones a costo`"),
        rows: z.array(amountRow).min(1).max(40),
      }),
    )
    .max(8)
    .default([])
    .describe("El resto (deudas, inversiones); se muestra plegado"),
});

export type EntriesCard = z.infer<typeof entriesSchema>;
export type BalancesCard = z.infer<typeof balancesSchema>;
type Entry = EntriesCard["entries"][number];
type Money = { readonly amount: number; readonly currency: string };

export type RenderedCard = { readonly html: string; readonly plain: string };

/** eve withholds larger call inputs from the session view the channel reads. */
const MAX_INPUT_CHARS = 15_000;

/** Throws, in words the model can act on, when a card could not be shown. */
export function assertRenderable(input: unknown): void {
  if (JSON.stringify(input).length > MAX_INPUT_CHARS) {
    throw new Error(
      "La tarjeta es demasiado grande. Acortá los textos o contestá con una tabla en Markdown.",
    );
  }
}

/** Throws when an entry in a single currency does not add up to zero. */
export function assertBalanced(entries: readonly Entry[]): void {
  for (const entry of entries) {
    const comparable =
      entry.postings.every(({ cost }) => cost === undefined) &&
      sumByCurrency(entry.postings).length === 1;
    const total = entry.postings.reduce((sum, { amount }) => sum + amount, 0);
    if (comparable && Math.abs(total) > 0.005) {
      throw new Error(
        `Los montos de «${entry.description}» no suman cero (dan ${total.toFixed(2)}). Copialos del journal y volvé a llamar.`,
      );
    }
  }
}

function isPesos(value: string): boolean {
  return value === "$" || value.toUpperCase() === "ARS";
}

function formatMoney({ amount, currency: code }: Money, decimals = 0): string {
  const whole = Math.abs(amount - Math.round(amount)) < 1e-9;
  const number = new Intl.NumberFormat("es-AR", {
    useGrouping: true,
    minimumFractionDigits: whole ? decimals : 2,
    maximumFractionDigits: isPesos(code) ? 2 : 8,
  }).format(Math.abs(amount));
  const sign = amount < 0 ? "−" : "";
  return isPesos(code) ? `${sign}$${number}` : `${sign}${code} ${number}`;
}

function sumByCurrency(rows: readonly Money[]): Money[] {
  const totals = new Map<string, number>();
  for (const { amount, currency: code } of rows) {
    const key = isPesos(code) ? "$" : code;
    totals.set(key, (totals.get(key) ?? 0) + amount);
  }
  return [...totals].map(([code, amount]) => ({
    amount: Number(amount.toFixed(8)),
    currency: code,
  }));
}

function formatTotal(rows: readonly Money[], decimals = 0): string {
  return sumByCurrency(rows)
    .map((total) => formatMoney(total, decimals))
    .join(" · ");
}

/** What the entry moved: its debits, in the currency of the first one. */
function headline(entry: Entry): Money {
  const debits = entry.postings.filter(({ amount }) => amount > 0);
  return (
    sumByCurrency(debits)[0] ?? {
      amount: 0,
      currency: entry.postings[0]?.currency ?? "$",
    }
  );
}

function isExpense(entry: Entry): boolean {
  return entry.postings.some(
    ({ account, amount }) => amount > 0 && account.startsWith("gastos"),
  );
}

function shortDate(date: string): string {
  const [, month, day] = date.split("-");
  return `${day}/${month}`;
}

function journalAmount(posting: Entry["postings"][number]): string {
  const number = posting.amount.toLocaleString("en-US", {
    useGrouping: false,
    maximumFractionDigits: 8,
  });
  const amount =
    posting.currency === "$" ? `$${number}` : `${number} ${posting.currency}`;
  return posting.cost ? `${amount} ${posting.cost}` : amount;
}

function journalText(entries: readonly Entry[]): string {
  const postings = entries.flatMap((entry) => entry.postings);
  const accountWidth = Math.max(...postings.map((p) => p.account.length));
  const amountWidth = Math.max(...postings.map((p) => journalAmount(p).length));
  return entries
    .map((entry) =>
      [
        `${entry.date} ${entry.description}`,
        ...entry.postings.map(
          (p) =>
            `  ${p.account.padEnd(accountWidth)}  ${journalAmount(p).padStart(amountWidth)}`,
        ),
      ].join("\n"),
    )
    .join("\n\n");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const TABLE = "<table bordered striped compact>";

function cell(html: string, align: "left" | "right" = "left", tag = "td") {
  return `<${tag} align="${align}">${html}</${tag}>`;
}

function details(summaryHtml: string, bodyHtml: string): string {
  return `<details><summary>${summaryHtml}</summary>${bodyHtml}</details>`;
}

function amountTable(rows: readonly z.infer<typeof amountRow>[]): string {
  const body = rows
    .map(
      (row) =>
        `<tr>${cell(escapeHtml(row.name))}${cell(escapeHtml(formatMoney(row, 2)), "right")}</tr>`,
    )
    .join("");
  return `${TABLE}${body}</table>`;
}

function route(entry: Entry): string {
  return `${entry.from} → ${entry.to}`;
}

function batchTable(entries: readonly Entry[], firstNumber: number): string {
  const expenses = entries.every(isExpense);
  const header = [
    cell("#", "left", "th"),
    cell(expenses ? "Gasto" : "Movimiento", "left", "th"),
    cell(expenses ? "Desde" : "Cuentas", "left", "th"),
    cell("Monto", "right", "th"),
  ].join("");
  const rows = entries.map((entry, index) =>
    [
      cell(String(firstNumber + index)),
      cell(escapeHtml(entry.description)),
      cell(escapeHtml(expenses ? entry.from : route(entry))),
      cell(escapeHtml(formatMoney(headline(entry))), "right"),
    ].join(""),
  );
  // A total of expenses, income and transfers together would mean nothing.
  const total = expenses
    ? `<tr><td colspan="3"><b>Total</b></td>${cell(`<b>${escapeHtml(formatTotal(entries.map(headline)))}</b>`, "right")}</tr>`
    : "";
  return `${TABLE}<tr>${header}</tr>${rows.map((row) => `<tr>${row}</tr>`).join("")}${total}</table>`;
}

export function renderEntries(card: EntriesCard): RenderedCard {
  const { entries, earlierPending } = card;
  const pending = [
    ...earlierPending,
    ...entries.map((entry) => ({
      name: entry.description,
      ...headline(entry),
    })),
  ];
  const journal = journalText(entries);
  const html: string[] = [];
  const plain: string[] = [];

  const [only] = entries;
  if (entries.length === 1 && only) {
    const amount = formatMoney(headline(only));
    html.push(
      `<p><b>${escapeHtml(only.description)}</b> · ${escapeHtml(amount)}</p>`,
      `<p>${escapeHtml(route(only))}</p>`,
      `<footer>${shortDate(only.date)}</footer>`,
    );
  } else {
    html.push(batchTable(entries, earlierPending.length + 1));
  }
  html.push(
    details(
      entries.length === 1 ? "Ver asiento" : "Ver asientos",
      `<pre><code class="language-hledger">${escapeHtml(journal)}</code></pre>`,
    ),
  );
  plain.push(journal);

  if (earlierPending.length > 0) {
    const items = pending.map(
      (row) => `${row.name} — ${formatMoney(row)}`,
    );
    html.push(
      details(
        `${pending.length} pendientes`,
        `<ol>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ol>`,
      ),
    );
    plain.push(
      `Pendientes: ${items.map((item, i) => `${i + 1}. ${item}`).join(" · ")}`,
    );
  }
  return { html: html.join(""), plain: plain.join("\n\n") };
}

export function renderBalances(card: BalancesCard): RenderedCard {
  const pesos = card.available.filter((row) => isPesos(row.currency));
  const html: string[] = [];
  const plain: string[] = [];
  if (pesos.length > 0) {
    const title = `${formatTotal(pesos, 2)} en pesos`;
    html.push(`<h3>${escapeHtml(title)}</h3>`);
    plain.push(title);
  }
  const lines = (rows: readonly z.infer<typeof amountRow>[]) =>
    rows.map((row) => `${row.name}: ${formatMoney(row, 2)}`).join("\n");

  html.push(amountTable(card.available));
  plain.push(lines(card.available));
  for (const group of card.groups) {
    const totals = sumByCurrency(group.rows);
    const title =
      totals.length === 1
        ? `${group.title} · ${formatTotal(group.rows, 2)}`
        : group.title;
    html.push(details(escapeHtml(title), amountTable(group.rows)));
    plain.push(`${title}\n${lines(group.rows)}`);
  }
  return { html: html.join(""), plain: plain.join("\n\n") };
}

/** Renders the input of a card tool call; undefined for anything else. */
export function renderCard(
  toolName: string,
  input: unknown,
): RenderedCard | undefined {
  if (toolName === "show_entries") {
    const parsed = entriesSchema.safeParse(input);
    return parsed.success ? renderEntries(parsed.data) : undefined;
  }
  if (toolName === "show_balances") {
    const parsed = balancesSchema.safeParse(input);
    return parsed.success ? renderBalances(parsed.data) : undefined;
  }
  return undefined;
}

/** What the model answers when the card already says everything. */
const NOTHING_TO_ADD = /^(?:anotado|listo)[.!]?$/i;

/**
 * The model's closing note as HTML, to go under a card in the same message.
 * Handles paragraphs, `code` and **bold**; undefined when the note has other
 * Markdown and needs its own message.
 */
export function noteHtml(note: string): string | undefined {
  const trimmed = note.trim();
  if (NOTHING_TO_ADD.test(trimmed)) {
    return "";
  }
  if (/^\s*(?:[|>#]|[-*+] |\d+[.)] |```|~~~)/m.test(trimmed)) {
    return undefined;
  }
  return trimmed
    .split(/\n+/)
    .map((line) => {
      const html = escapeHtml(line)
        .split(/(`[^`]+`)/)
        .map((part) =>
          /^`[^`]+`$/.test(part)
            ? `<code>${part.slice(1, -1)}</code>`
            : part.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"),
        )
        .join("");
      return `<p>${html}</p>`;
    })
    .join("");
}
