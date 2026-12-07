import type { CompactionSettings } from "@earendil-works/pi-durable";

const SOL = "openai-codex/gpt-6.2-sol";
const DEFAULT_BACKGROUND_TOKENS = 32768;

// On the current 500k context window this starts background compaction above 262,144 tokens.
// Keep the blocking threshold and the most recent 40k tokens unchanged.
export const HARNESS_COMPACTION: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  backgroundTokens: DEFAULT_BACKGROUND_TOKENS,
  keepRecentTokens: 40000,
  modelOverrides: { [SOL]: { backgroundTokens: 221472 } },
};

/** Helpers on Sol retain the previous threshold; other inherited settings remain intact. */
export function helperCompaction(model: { provider: string; modelId: string }, inherited?: CompactionSettings): CompactionSettings | undefined {
  if (`${model.provider}/${model.modelId}` !== SOL) return inherited;
  return {
    ...inherited,
    modelOverrides: {
      ...inherited?.modelOverrides,
      [SOL]: { ...inherited?.modelOverrides?.[SOL], backgroundTokens: DEFAULT_BACKGROUND_TOKENS },
    },
  };
}
