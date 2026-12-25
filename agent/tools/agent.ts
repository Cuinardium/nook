import { disableTool } from "eve/tools";

// Each call starts a full copy of this agent with its own step budget, which
// would sidestep the per-turn limit in agent.ts. Nothing here needs delegation.
export default disableTool();
