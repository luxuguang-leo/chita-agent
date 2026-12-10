/**
 * Build the OpenAI-compatible worker (and judge) from config.
 * Every call site goes through here so a config baseUrl cannot be
 * shadowed by a hardcoded DeepSeek endpoint.
 */

import { OpenAICompatibleProvider } from "@chita/ai/src/index.ts";
import { baseUrlFor, type Config } from "./config.ts";

export function makeWorkerProvider(cfg: Config, apiKey: string, model?: string): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    baseUrl: baseUrlFor(cfg),
    apiKey,
    model: model ?? cfg.model,
  });
}
