/**
 * The judge must name a model that exists on the configured endpoint.
 * DeepSeek keeps its two-tier split; any other baseUrl must not send
 * `deepseek-v4-*` (a Gemini endpoint 404s on it).
 */

import { test, expect } from "bun:test";
import { DEFAULT_CONFIG, type Config } from "./config.ts";
import { judgeModelFor } from "./provider.ts";

const config = (patch: Partial<Config>): Config => ({ ...DEFAULT_CONFIG, ...patch });

test("deepseek keeps the two-tier judge split", () => {
  expect(judgeModelFor(config({ model: "deepseek-v4-flash" }))).toBe("deepseek-v4-pro");
  expect(judgeModelFor(config({ model: "deepseek-v4-pro" }))).toBe("deepseek-v4-flash");
  expect(
    judgeModelFor(config({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-flash" }))
  ).toBe("deepseek-v4-pro");
});

test("a non-deepseek endpoint never sends a deepseek judge model", () => {
  const gemini = judgeModelFor(
    config({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-3.5-flash-lite",
    })
  );
  expect(gemini).toBe("gemini-3.5-flash-lite");
  expect(gemini.startsWith("deepseek")).toBe(false);
});

test("CHITA_JUDGE_MODEL overrides both branches", () => {
  const prev = process.env.CHITA_JUDGE_MODEL;
  try {
    process.env.CHITA_JUDGE_MODEL = "judge-x";
    expect(judgeModelFor(config({ model: "deepseek-v4-flash" }))).toBe("judge-x");
    expect(
      judgeModelFor(
        config({
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          model: "gemini-3.5-flash-lite",
        })
      )
    ).toBe("judge-x");
  } finally {
    if (prev === undefined) delete process.env.CHITA_JUDGE_MODEL;
    else process.env.CHITA_JUDGE_MODEL = prev;
  }
});
