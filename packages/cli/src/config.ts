/**
 * chita config module (part of the cli package)
 *
 * Location: ~/.chita/config.json
 * API key: read only from environment (CHITA_API_KEY) — never in config.json,
 *          never in git, never in conversation.
 */

import { mkdirSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reachableCompactCap } from "../../agent/src/compact-line.ts";

export interface Config {
  /** Default provider (OpenAI-compatible first, v2.1 §2.1) */
  provider: string;
  /** Model name, e.g. "deepseek-chat" */
  model: string;
  /** Default tool permission: allow | ask | deny (v2.1 §2.3) */
  permissionDefault: "allow" | "ask" | "deny";
  /** Model context window in tokens. Used for context compaction threshold
   *  and status-bar ctx % display (cur-057 fix: no longer doubles as the
   *  per-run spend fuse — see budgetTokens). Inferred from the model
   *  name when not set explicitly (DeepSeek 1M, Claude 200K, GLM/Moonshot/
   *  Qwen 128K). */
  contextWindow: number;
  /** Per-run cumulative API spend fuse (tokens), decoupled from contextWindow.
   *  Defaults to contextWindow × 8 when not set — long tasks re-send the whole
   *  session every turn, so a 128K context can burn 161K+ in one run; the fuse
   *  must scale with the model, not equal the context window. */
  budgetTokens?: number;
  /** Absolute auto-compact cap (tokens). When set, compaction fires at
   *  min(autoCompactAt, compactTokens). Can only move the trigger earlier
   *  than the model-window formula (and never above the run-reachability
   *  cap — see reachableCompactCap). */
  compactTokens?: number;
  /** Fraction of the effective window (contextWindow minus the output
   *  reserve) at which to compact. Optional. Can only move the trigger
   *  earlier than the Claude Code buffer formula — a value whose line sits
   *  above that formula is ignored. Range (0, 1]. */
  compactRatio?: number;
  /** OpenAI-compatible endpoint. Empty or missing falls back to DeepSeek
   *  via baseUrlFor(); a non-empty value is used as written (trim only). */
  baseUrl?: string;
}

export const DEFAULT_CONFIG: Config = {
  provider: "openai-compatible",
  model: "deepseek-chat",
  permissionDefault: "ask",
  contextWindow: 131_072,
};

/** Used when config.baseUrl is missing or blank. DeepSeek stays the default
 *  so an old config.json (no baseUrl key) keeps talking to DeepSeek. */
export const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";

/** Resolve the endpoint a provider should call. Trim only — a non-empty
 *  dirty value is passed through, never rewritten to the default. */
export function baseUrlFor(cfg: Config): string {
  const v = typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim() : "";
  return v || DEFAULT_BASE_URL;
}

/** Tokens held back for the model's reply / the compaction summary.
 *  Claude Code: min(model max output, 20_000). chita has no per-model
 *  output cap here, so the reserve is 20_000, further capped at 25% of
 *  the window so a 16K model still has a positive threshold. */
export const AUTOCOMPACT_OUTPUT_RESERVE = 20_000;
/** Extra gap before the effective window fills. Claude Code's
 *  AUTOCOMPACT_BUFFER_TOKENS. Capped at 25% of the effective window. */
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000;

/** Config directory (decision #6: ~/.chita/) */
export const CONFIG_DIR = `${process.env.HOME}/.chita`;
export const CONFIG_PATH = `${CONFIG_DIR}/config.json`;

/** Whitelist: config.json only accepts these keys; unknown keys (e.g. apiKey) never enter memory */
const CONFIG_KEYS = ["provider", "model", "permissionDefault", "contextWindow", "budgetTokens", "compactTokens", "compactRatio", "baseUrl"] as const;

/** Absolute token count at which auto-compact fires.
 *
 *  Claude Code (`autoCompact.ts`):
 *    effective  = contextWindow - min(20_000, 25% of the window)
 *    threshold  = effective - min(13_000, 25% of effective)
 *  A 200K window lands on 167_000, the same point as Claude Code's
 *  `effective - 13_000`. A 1,048,576 window would land on 1,015,576 — but see
 *  the cap below, which is what a 1M window actually gets.
 *
 *  The window formula alone is not reachable inside one run: the per-run spend
 *  fuse fires first (cur-20261206-003 finding 1). So the line is also capped at
 *  `reachableCompactCap(budgetTokensFor(cfg))` — 200,000 for the default
 *  DeepSeek config (sqrt(2,000,000 × 20,000)) — which is the longest context
 *  one run can grow to while keeping half its fuse. The hard bound
 *  sqrt(2·B·g) = 282,842 is where the fuse fires in the same turn compaction
 *  would, so the run dies anyway; the cap stays below it. 200K and smaller
 *  windows are below the cap and keep the Claude Code line exactly.
 *
 *  `compactRatio` (0, 1] and explicit `compactTokens` can only move this
 *  earlier. The loop compares the local estimate against this number with
 *  thresholdRatio 1 — do not multiply by 0.9 again. */
export function autoCompactAt(cfg: Config): number {
  const rawWindow = Number(cfg.contextWindow);
  // Library callers pass Partial<Config>; a missing window must not turn the
  // threshold into NaN (NaN compares false everywhere → compaction never fires,
  // silently). Fall back to the default window instead.
  const window = Number.isFinite(rawWindow)
    ? Math.max(1, Math.floor(rawWindow))
    : DEFAULT_CONFIG.contextWindow;
  const outputReserve = Math.min(AUTOCOMPACT_OUTPUT_RESERVE, Math.floor(window * 0.25));
  const effective = Math.max(1, window - outputReserve);
  const buffer = Math.min(AUTOCOMPACT_BUFFER_TOKENS, Math.floor(effective * 0.25));
  let threshold = Math.max(1, effective - buffer);

  // Reachability: a line the run's spend fuse beats is a line that never fires.
  threshold = Math.min(threshold, reachableCompactCap(budgetTokensFor(cfg)));

  const ratio = cfg.compactRatio;
  if (typeof ratio === "number" && ratio > 0 && ratio <= 1) {
    threshold = Math.min(threshold, Math.max(1, Math.floor(effective * ratio)));
  }
  if (typeof cfg.compactTokens === "number" && cfg.compactTokens > 0) {
    threshold = Math.min(threshold, cfg.compactTokens);
  }
  return threshold;
}

/** Per-run spend fuse: explicit budgetTokens wins, else contextWindow × 8.
 *  contextWindow × 8 keeps the original "model-scaled ceiling" intent (cur-057)
 *  while giving long multi-turn runs headroom: 128K ctx → 1M fuse.
 *  Capped at 2M even for 1M-context models (DeepSeek) so a default config
 *  can't silently budget 8M tokens per run (cur-058 review: explicit
 *  budgetTokens still wins and is uncapped). */
export function budgetTokensFor(cfg: Config): number {
  if (cfg.budgetTokens !== undefined) return cfg.budgetTokens;
  return Math.min(cfg.contextWindow * 8, 2_000_000);
}

/** Known model context windows (tokens). Prefix-matched, most specific
 *  first — mirrors how litellm/openrouter resolve contexts: DS 1M, Kimi
 *  variant sizes, Claude 200K, GPT-4.1 1M, etc. (Leo: 1M is DS-specific,
 *  not every model.) */
const MODEL_CONTEXTS: Array<[RegExp, number]> = [
  [/^deepseek/, 1_048_576], // DS 1M
  [/^moonshot-v1-(128k|32k)/, 131_072],
  [/^moonshot/, 131_072],
  [/^glm-4/, 131_072],
  [/^claude/, 200_000],
  [/^gpt-4\.1/, 1_048_576],
  [/^gpt-4/, 131_072],
  [/^gpt-3\.5/, 16_385],
  [/^llama3/, 131_072],
  [/^qwen/, 131_072],
];

/** Infer a model's context window from its name; -8k/-32k/-128k/-1m suffixes
 *  win when present; falls back to DEFAULT. */
export function inferContextWindow(model: string): number {
  const m = model.match(/-(\d+)k$/i) ?? model.match(/-(\d+)m$/i);
  if (m) {
    const n = Number(m[1]);
    return /m$/i.test(m[0]) ? n * 1_048_576 : n * 1024;
  }
  for (const [re, ctx] of MODEL_CONTEXTS) {
    if (re.test(model)) return ctx;
  }
  return DEFAULT_CONFIG.contextWindow;
}

/** Whitelist-pick a config object. Unknown keys (apiKey, notes, …) never
 *  enter memory. contextWindow is inferred from the model when absent. */
export function configFromRaw(parsed: Record<string, unknown>): Config {
  const picked: Record<string, unknown> = {};
  for (const k of CONFIG_KEYS) {
    if (k in parsed) picked[k] = parsed[k];
  }
  const cfg = { ...DEFAULT_CONFIG, ...(picked as Partial<Config>) };
  // explicit config wins; otherwise infer from the model name
  if (!("contextWindow" in parsed)) {
    cfg.contextWindow = inferContextWindow((parsed.model as string) ?? cfg.model);
  }
  return cfg;
}

/** Load config; returns defaults if file is missing (never auto-creates; only init writes).
 *  contextWindow defaults by model when not explicitly set. */
export function loadConfig(): Config {
  try {
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return configFromRaw(parsed);
  } catch {
    return DEFAULT_CONFIG;
  }
}

/** API key comes only from environment or ~/.chita/.env (never config.json,
 *  never conversation). Precedence: CHITA_API_KEY env > ~/.chita/.env. */
export function apiKey(): string | null {
  if (process.env.CHITA_API_KEY) return process.env.CHITA_API_KEY;
  // chita's own key file (~/.chita/.env): "CHITA_API_KEY=sk-..."
  try {
    const raw = readFileSync(join(CONFIG_DIR, ".env"), "utf-8");
    const m = raw.match(/^CHITA_API_KEY=(.+)$/m);
    if (m) return m[1].trim();
  } catch {
    // no .env — caller decides (missing key)
  }
  return null;
}

/** chita init: create ~/.chita/ + config.json; skip if already present */
export function initConfig(): { created: boolean; path: string } {
  if (existsSync(CONFIG_PATH)) return { created: false, path: CONFIG_PATH };
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
  return { created: true, path: CONFIG_PATH };
}
