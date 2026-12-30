import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  assertBalanced,
  assertRenderable,
  entriesSchema,
} from "../lib/cards.ts";

/** No effects: the Telegram channel reads the input and draws the card. */
export default defineTool({
  description:
    "Muestra en el chat la tarjeta de las entradas que acabás de escribir en el journal, con su asiento completo. Llamala una vez por turno, después de escribirlas y de que `hledger check` pase, con todas juntas. No escribe nada en el journal.",
  inputSchema: entriesSchema,
  outputSchema: z.object({ shown: z.literal(true), next: z.string() }),
  async execute(input) {
    assertRenderable(input);
    assertBalanced(input.entries);
    return {
      shown: true as const,
      next: "La tarjeta ya muestra asientos, montos y pendientes: no los repitas. Cerrá con «Anotado.», o con una nota de una línea sólo si hubo una duda real.",
    };
  },
});
