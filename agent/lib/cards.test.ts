import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertBalanced,
  assertRenderable,
  balancesSchema,
  entriesSchema,
  noteHtml,
  renderBalances,
  renderCard,
  renderEntries,
} from "./cards.ts";

const entry = (
  description: string,
  amount: number,
  to = "gastos:comida",
  from = "activos:bancos:bbva:ARS",
) => ({
  date: "2026-12-30",
  description,
  from: "BBVA",
  to: "Comida",
  postings: [
    { account: to, amount, currency: "$" },
    { account: from, amount: -amount, currency: "$" },
  ],
});

describe("renderEntries", () => {
  it("shows one entry with its route, date and aligned journal text", () => {
    const { html, plain } = renderEntries(
      entriesSchema.parse({ entries: [entry("Café <b>", 4500)] }),
    );
    assert.match(html, /<p><b>Café &lt;b&gt;<\/b> · \$4\.500<\/p>/);
    assert.match(html, /<p>BBVA → Comida<\/p><footer>30\/12<\/footer>/);
    assert.doesNotMatch(html, /pendiente|<table/);
    assert.equal(
      plain,
      [
        "2026-12-30 Café <b>",
        "  gastos:comida             $4500",
        "  activos:bancos:bbva:ARS  $-4500",
      ].join("\n"),
    );
  });

  it("totals a batch of expenses and numbers it after the pending ones", () => {
    const { html, plain } = renderEntries(
      entriesSchema.parse({
        entries: [entry("Café", 4500), entry("Súper", 12000.5)],
        earlierPending: [{ name: "Uber", amount: 800, currency: "$" }],
      }),
    );
    assert.match(html, />Gasto<.*>Desde</);
    assert.match(html, />2<\/td>.*Café.*>3<\/td>.*Súper/);
    assert.match(html, /<b>\$16\.500,50<\/b>/);
    assert.match(html, /<summary>3 pendientes<\/summary>/);
    assert.match(plain, /Pendientes: 1\. Uber — \$800 · 2\. Café/);
  });

  it("does not total a batch that mixes expenses and transfers", () => {
    const { html } = renderEntries(
      entriesSchema.parse({
        entries: [
          entry("Café", 4500),
          entry("Traspaso", 100, "activos:bancos:uala:ARS"),
        ],
      }),
    );
    assert.match(html, />Movimiento<.*>Cuentas</);
    assert.doesNotMatch(html, /Total/);
  });
});

describe("assertBalanced", () => {
  it("refuses amounts that do not add up to zero", () => {
    const bad = entry("Café", 4500);
    const [first] = bad.postings;
    assert.ok(first);
    first.amount = 450;
    assert.throws(() => assertBalanced([bad]), /Café.*no suman cero/);
    assert.doesNotThrow(() => assertBalanced([entry("Café", 0.1 + 0.2)]));
  });

  it("does not judge entries with costs or several currencies", () => {
    const exchange = entry("Dólares", 100);
    const [first] = exchange.postings;
    assert.ok(first);
    first.currency = "USD";
    first.amount = 1;
    assert.doesNotThrow(() => assertBalanced([exchange]));
  });
});

describe("renderBalances", () => {
  it("titles with the pesos only and folds the other groups", () => {
    const { html, plain } = renderBalances(
      balancesSchema.parse({
        available: [
          { name: "BBVA", amount: 1936903.73, currency: "$" },
          { name: "Efectivo", amount: 20500, currency: "ARS" },
          { name: "Dólares", amount: 739.1, currency: "USD" },
        ],
        groups: [
          {
            title: "Me deben",
            rows: [
              { name: "Ana", amount: 1000, currency: "$" },
              { name: "Beto", amount: -200, currency: "$" },
            ],
          },
        ],
      }),
    );
    assert.match(html, /<h3>\$1\.957\.403,73 en pesos<\/h3>/);
    assert.match(html, /USD 739,10/);
    assert.match(html, /<summary>Me deben · \$800,00<\/summary>/);
    assert.match(plain, /Beto: −\$200,00/);
  });
});

describe("renderCard", () => {
  it("returns nothing for an unknown tool or a withheld input", () => {
    assert.equal(renderCard("bash", {}), undefined);
    assert.equal(renderCard("show_entries", undefined), undefined);
  });

  it("refuses an input eve would withhold from the view", () => {
    assert.throws(() => assertRenderable({ a: "x".repeat(16_000) }), /grande/);
  });
});

describe("noteHtml", () => {
  it("formats a short note and drops a bare confirmation", () => {
    assert.equal(
      noteHtml("Usé `gastos:a` <x>\n**Ojo**"),
      "<p>Usé <code>gastos:a</code> &lt;x&gt;</p><p><b>Ojo</b></p>",
    );
    assert.equal(noteHtml("Anotado."), "");
  });

  it("leaves lists and tables to their own message", () => {
    assert.equal(noteHtml("Falta:\n- a"), undefined);
    assert.equal(noteHtml("| a | b |"), undefined);
  });
});
