import { disableTool } from "eve/tools";

// Fetches from the app runtime, not the sandbox, so text injected through a
// receipt or a bank movement could use it to send journal data out.
// Bookkeeping needs no browsing: prices come from update_prices.
export default disableTool();
