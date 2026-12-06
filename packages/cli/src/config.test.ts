/**
 * config tests — budgetTokensFor per-run spend fuse semantics (cur-058 review)
 *
 * Covers: default contextWindow×8, 2M cap for 1M-context models, explicit
 * budgetTokens wins uncapped. These pin the decoupling between the spend
 * fuse and the context window (the original bug: maxTokens === contextWindow
 * killed long runs at 131072).
 */

import { test, expect } from "bun:test";
import { autoCompactAt, budgetTokensFor, DEFAULT_CONFIG, type Config } from "./config.ts";

test("budgetTokensFor: default = contextWindow × 8 (128K ctx → 1,048,576)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 131_072 };
  expect(budgetTokensFor(cfg)).toBe(131_072 * 8);
});

test("budgetTokensFor: capped at 2M for 1M-context models (DeepSeek)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576 };
  expect(budgetTokensFor(cfg)).toBe(2_000_000);
});

test("budgetTokensFor: explicit budgetTokens wins and is uncapped", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576, budgetTokens: 5_000_000 };
  expect(budgetTokensFor(cfg)).toBe(5_000_000);
});

test("budgetTokensFor: zero/negative explicit value is honored (no magic floor)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 131_072, budgetTokens: 0 };
  expect(budgetTokensFor(cfg)).toBe(0);
});

// --- autoCompactAt: Claude Code line, scaled to the model window ---
// effective = window - min(20_000, 25% of window)
// threshold = effective - min(13_000, 25% of effective)
// 200K → 167_000. 1,048,576 → 1,015,576. 131_072 → 98_072.

test("autoCompactAt: 200K window matches Claude Code (167_000)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 200_000 };
  expect(autoCompactAt(cfg)).toBe(167_000);
});

test("autoCompactAt: 1M window is window − 20K − 13K (1_015_576)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576 };
  expect(autoCompactAt(cfg)).toBe(1_015_576);
});

test("autoCompactAt: 128K window keeps the 20K + 13K reserves (98_072)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 131_072 };
  expect(autoCompactAt(cfg)).toBe(98_072);
});

test("autoCompactAt: compactRatio can only move the trigger earlier", () => {
  const early = { ...DEFAULT_CONFIG, contextWindow: 200_000, compactRatio: 0.5 };
  expect(autoCompactAt(early)).toBe(90_000); // floor(180_000 × 0.5)
  const late = { ...DEFAULT_CONFIG, contextWindow: 200_000, compactRatio: 0.99 };
  expect(autoCompactAt(late)).toBe(167_000); // above the buffer line, ignored
});

test("autoCompactAt: explicit compactTokens lowers the line", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576, compactTokens: 96_000 };
  expect(autoCompactAt(cfg)).toBe(96_000);
});

test("autoCompactAt: compactTokens above the formula does not raise it", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 131_072, compactTokens: 1_000_000 };
  expect(autoCompactAt(cfg)).toBe(98_072);
});

test("autoCompactAt: 16K window stays inside the window", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 16_385 };
  const at = autoCompactAt(cfg);
  // 16_385 − 4_096 (25% reserve) = 12_289; − 3_072 (25% buffer) = 9_217.
  // Pin the exact number: a range assertion never fails when the formula moves.
  expect(at).toBe(9_217);
});

test("autoCompactAt: missing contextWindow falls back instead of NaN", () => {
  // Library callers pass Partial<Config>. Math.max(1, NaN) is NaN, which would
  // propagate to ContextManager and disable compaction silently.
  const cfg = { ...DEFAULT_CONFIG } as Config;
  delete (cfg as Partial<Config>).contextWindow;
  expect(autoCompactAt(cfg)).toBe(autoCompactAt(DEFAULT_CONFIG));
});
