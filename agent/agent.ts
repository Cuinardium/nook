import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { defineAgent, defineDynamic } from "eve";
import { createMaxStepsHarness } from "eve/experimental/harness";
import { getConfig } from "./lib/config.ts";

// OpenCode Go models are not in the AI Gateway catalog, so the context window
// must be stated explicitly for compaction. Definition-level read: tolerates
// absence, and `|| fallback` also absorbs NaN from garbage values.
const CONTEXT_TOKENS = Number(process.env.NOOK_MODEL_CONTEXT_TOKENS) || 131072;

// eve sets no per-turn step limit, and the Ualá cron starts turns nobody is
// watching. A step is one model call plus its tool calls; a full cron batch (25
// movements) fits even at two steps per movement.
const MAX_TURN_STEPS = 60;

// Built lazily on the first model call: authored modules are evaluated at build
// time without production env, and the API key is required.
// One model per eve session so every OpenCode Go request carries a stable
// per-conversation `x-opencode-session` header (required from 09/06). Bounded
// because the process outlives its sessions.
const MAX_CACHED_MODELS = 64;
type OpenCodeModel = ReturnType<ReturnType<typeof createOpenAICompatible>>;
const models = new Map<string, OpenCodeModel>();
function opencodeModel(sessionId: string) {
  const cached = models.get(sessionId);
  if (cached) {
    return cached;
  }
  const { openCodeBaseUrl, openCodeApiKey, openCodeModel } = getConfig();
  const model = createOpenAICompatible({
    name: "opencode-go",
    baseURL: openCodeBaseUrl,
    apiKey: openCodeApiKey,
    headers: { "x-opencode-session": sessionId },
  })(openCodeModel);
  if (models.size >= MAX_CACHED_MODELS) {
    const oldest = models.keys().next().value;
    if (oldest !== undefined) {
      models.delete(oldest);
    }
  }
  models.set(sessionId, model);
  return model;
}

export default defineAgent({
  model: defineDynamic((ctx) => ({
    model: opencodeModel(ctx.session.id),
    modelContextWindowTokens: CONTEXT_TOKENS,
  })),
  compaction: {
    threshold: 0.75,
    modelContextWindowTokens: CONTEXT_TOKENS,
  },
  experimental: {
    // Passed bare, not as `{ replace }`, so it wraps eve's default stack:
    // compaction, retries and the tool-output budget stay in place.
    harness: createMaxStepsHarness(MAX_TURN_STEPS, { onExceed: "wrapUp" }),
  },
});
