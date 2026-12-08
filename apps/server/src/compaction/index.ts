import type { ProviderRequestOptions } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { AgentDoc, CompactionTask, ROOT_CONVERSATION_ID, hook, type CompactionHooks, type Extension } from "@earendil-works/pi-durable";
import type { Logger } from "../ports.ts";
import { containsCheckpointMarker, encodeCheckpoint, replayPayload } from "./checkpoint.ts";
import { compactRemotely, isNativeModel } from "./remote.ts";

/** pi-durable's durable stream settings cannot store callbacks; install them at the provider boundary. */
function replayOptions<T extends ProviderRequestOptions | undefined>(options: T) {
  const onPayload: NonNullable<ProviderRequestOptions["onPayload"]> = async (payload, model) => {
    const next = await options?.onPayload?.(payload, model) ?? payload;
    return replayPayload(next, isNativeModel(model));
  };
  return Object.assign({}, options, { onPayload });
}

export function withCompactionReplay(provider: Provider): Provider {
  return {
    ...provider,
    stream(model, context, options) {
      return provider.stream(model, context, replayOptions(options));
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(model, context, replayOptions(options));
    },
  };
}

export function nativeCompactionHook(log: Logger): CompactionHooks["beforeCompact"] {
  return async (compaction, api, context) => {
    const textFallback = (reason?: string) => {
      if (containsCheckpointMarker(compaction.messages) || containsCheckpointMarker(compaction.instructions)) {
        log.warn("native Codex compaction declined to preserve checkpoint", { reason: reason ?? "native_compaction_unavailable" });
        // pi-durable completes without writing a summary; undefined would run the text summarizer.
        return { decline: true } as const;
      }
      if (reason !== undefined) log.warn("native Codex compaction fell back to text", { reason });
      return undefined;
    };
    // Children never compact natively, but a fork can start with an inherited native checkpoint.
    if (api.conversationId !== ROOT_CONVERSATION_ID) return textFallback();
    try {
      const agent = await api.snapshot(AgentDoc, api.conversationId, context);
      const ref = agent?.model;
      if (ref === undefined || !isNativeModel(ref)) return textFallback();
      const model = api.models.getModel(ref.provider, ref.modelId);
      if (model === undefined) throw new Error("model_unavailable");
      const messages = compaction.instructions === undefined ? compaction.messages : [
        ...compaction.messages,
        { role: "user" as const, content: compaction.instructions, timestamp: Date.now() },
      ];
      const { item, usage } = await compactRemotely(api.models, model, messages, { signal: context.abortSignal });
      context.abortSignal?.throwIfAborted();
      const summary = encodeCheckpoint(item);
      log.info("native Codex compaction", { model: `${ref.provider}/${ref.modelId}`, messages: compaction.messages.length, itemBytes: Buffer.byteLength(JSON.stringify(item)),
        usageReported: usage !== undefined, ...(usage === undefined ? {} : { inputCount: usage.inputTokens, outputCount: usage.outputTokens,
          ...(usage.cachedInputTokens === undefined ? {} : { cachedInputCount: usage.cachedInputTokens }) }) });
      return { summary };
    } catch (error) {
      // A task abort is settled by pi-durable, not by either compaction path.
      context.abortSignal?.throwIfAborted();
      const safeReasons = ["model_unavailable", "compaction_request_failed", "compaction_response_invalid", "invalid_compaction_item"];
      const reason = error instanceof Error && safeReasons.includes(error.message) ? error.message : "native_request_or_checkpoint_failed";
      return textFallback(reason);
    }
  };
}

export function nativeCompactionExtension(log: Logger): Extension {
  return { name: "longbow.native-codex-compaction", hooks: [hook(CompactionTask, { beforeCompact: nativeCompactionHook(log) })] };
}
