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

/** The judge runs on the same endpoint as the worker, so it cannot keep
 *  DeepSeek's two-tier names when the baseUrl points elsewhere — a Gemini
 *  endpoint 404s on `deepseek-v4-pro`. DeepSeek keeps the original split;
 *  other providers reuse the worker model unless CHITA_JUDGE_MODEL overrides. */
export function judgeModelFor(cfg: Config): string {
  const override = process.env.CHITA_JUDGE_MODEL?.trim();
  if (override) return override;
  if (baseUrlFor(cfg).includes("deepseek")) {
    return cfg.model === "deepseek-v4-pro" ? "deepseek-v4-flash" : "deepseek-v4-pro";
  }
  return cfg.model;
}
