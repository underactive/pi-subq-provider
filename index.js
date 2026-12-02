import { classify } from "./decisions.js";

/** @import { ExtensionAPI } from "@earendil-works/pi-coding-agent" */

/** @param {ExtensionAPI} pi */
export default function subq(pi) {
  pi.registerProvider("subq", {
    name: "SubQ",
    baseUrl: "https://api.subq.ai/v1",
    apiKey: "$SUBQ_API_KEY",
    // Savant speaks OpenAI Chat Completions, so Pi's own transport streams it.
    api: "openai-completions",
    // Snap answers typed questions instead of chatting, on an endpoint of its own.
    classifiers: { "subq-decisions": { classify } },
    models: [
      {
        id: "subq-savant-1.4",
        name: "SubQ Savant 1.4",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 4000000,
        // SubQ documents no output limit. This is the limit its coding-agent guide uses.
        maxTokens: 128000,
        cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
        // Savant has three efforts and cannot stop reasoning. Pi offers the levels mapped to a string
        // and raises any other level to the next one offered, which is how SubQ treats them too:
        // minimal runs as low, medium as high, and xhigh as max.
        thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
        // Savant rejects every temperature except 1. Pi merges these parameters into the request last,
        // so this replaces a temperature that a caller set.
        samplingParams: { temperature: 1 },
        compat: {
          maxTokensField: "max_tokens",
          supportsDeveloperRole: false,
          // Neither `store` nor the prompt cache retention fields are part of SubQ's API.
          supportsStore: false,
          supportsLongCacheRetention: false,
        },
      },
      {
        type: "classifier",
        id: "subq-snap-1.2",
        name: "SubQ Snap 1.2",
        api: "subq-decisions",
        input: ["text", "image"],
        contextWindow: 393216,
        cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  pi.on("session_start", async (_event, ctx) => {
    // Pi rejects the first prompt without a key; say so before the user types it.
    if (!ctx.hasUI || ctx.model?.provider !== "subq") return;
    if (!(await ctx.modelRegistry.getApiKeyForProvider("subq"))) {
      ctx.ui.notify("No SubQ API key. Run /login subq or set SUBQ_API_KEY.", "warning");
    }
  });
}
