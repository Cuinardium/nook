import { defineTool } from "eve/tools";
import { z } from "zod";
import { assertRenderable, balancesSchema } from "../lib/cards.ts";

/** No effects: the Telegram channel reads the input and draws the card. */
export default defineTool({
  description:
    "Muestra en el chat la tarjeta de saldos por cuenta. Usala cuando el usuario pide sus saldos en general. Los totales los calcula la tarjeta. Para el saldo de una sola cuenta contestá con una frase, sin tarjeta.",
  inputSchema: balancesSchema,
  outputSchema: z.object({ shown: z.literal(true), next: z.string() }),
  async execute(input) {
    assertRenderable(input);
    return {
      shown: true as const,
      next: "La tarjeta ya muestra los saldos: no los repitas. Cerrá con «Listo.», o con una línea sólo si falta una cuenta o un dato.",
    };
  },
});
