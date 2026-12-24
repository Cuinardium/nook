import {
  defineDynamic,
  defineMcpClientConnection,
} from "eve/connections";
import { nookUserOf } from "../lib/caller";
import { UALA_MCP_URL, UALA_TOOL_ALLOWLIST } from "../lib/uala/config";
import { hasActiveConnection } from "../lib/uala/connection-store";
import {
  forceAccessTokenRefresh,
  getValidAccessToken,
} from "../lib/uala/tokens";

/**
 * Per-user, read-only Ualá MCP connection. Only registered nook users with an
 * active Ualá grant see the connection; tokens live in nook.db and never reach
 * the model. The allowlist keeps CBU/CUIT-bearing account/contact tools,
 * send_feedback, and any future write tool out of the model's surface.
 */
export default defineDynamic((ctx) => {
  const user = nookUserOf(ctx.session.auth.current);
  if (!user || !hasActiveConnection(user.principalId)) {
    return null;
  }
  return defineMcpClientConnection({
    url: UALA_MCP_URL,
    description:
      "Ualá del usuario (solo lectura): saldos y movimientos de caja de ahorro ARS/USD y tarjeta de crédito. Usala solo para datos de la cuenta Ualá.",
    instanceKey: `uala:${user.principalId}`,
    auth: {
      principalType: "user",
      getToken: async () => {
        const token = await getValidAccessToken(user.principalId);
        return { token: token.accessToken, expiresAt: token.expiresAt };
      },
      evict: async () => {
        try {
          await forceAccessTokenRefresh(user.principalId);
        } catch {
          // Best effort: the runtime retries getToken after evicting.
        }
      },
    },
    tools: { allow: [...UALA_TOOL_ALLOWLIST] },
  });
});
