export const UALA_BASE_URL = "https://mcp.uala.bank";
export const UALA_MCP_URL = `${UALA_BASE_URL}/mcp`;
export const UALA_READ_SCOPE =
  "accounts:read cards:read";

export const UALA_TOOL_ALLOWLIST = [
  "get_balance",
  "get_recent_transactions",
  "get_credit_card_transactions",
] as const;

export const REFRESH_MARGIN_MS = 60_000;
export const HTTP_TIMEOUT_MS = 15_000;
