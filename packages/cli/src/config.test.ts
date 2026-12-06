/**
 * config tests — spend fuse + auto-compact line semantics (cur-058 review,
 * cur-20261206-003 finding 1)
 *
 * Covers: default contextWindow×8, 2M cap for 1M-context models, explicit
 * budgetTokens wins uncapped — plus the reachability guard: the compact line
 * must be reachable inside ONE run, otherwise the fuse ends the run before the
 * context ever grows to it (the 1M-window bug: a 1,015,576 line vs a 2,000,000
 * fuse that fires first).
 */

import { test, expect } from "bun:test";
import { autoCompactAt, budgetTokensFor, inferContextWindow, DEFAULT_CONFIG, type Config } from "./config.ts";
import { AgentLoop, type ChatMessage, type Provider, type StreamEvent } from "../../agent/src/loop.ts";
import { estimateMessagesTokens, estimateTokens } from "../../agent/src/context.ts";
import { AUTOCOMPACT_GROWTH_PER_TURN, reachableCompactCap } from "../../agent/src/compact-line.ts";
import { ToolRegistry, type Tool } from "../../tools/src/index.ts";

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
// 200K → 167_000. 131_072 → 98_072. 16_385 → 9_217.
// A 1M window would give 1,015,576 — the reachability cap replaces it.

test("autoCompactAt: 200K window matches Claude Code (167_000)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 200_000 };
  expect(autoCompactAt(cfg)).toBe(167_000);
});

test("autoCompactAt: 128K window keeps the 20K + 13K reserves (98_072)", () => {
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 131_072 };
  expect(autoCompactAt(cfg)).toBe(98_072);
});

test("autoCompactAt: 1M window is capped at what one run can reach (200_000)", () => {
  // window formula alone: 1,048,576 − 20,000 − 13,000 = 1,015,576, which the
  // 2,000,000 per-run fuse beats (every turn re-sends the whole conversation,
  // so the run burns its fuse with the context still around 200K). The cap is
  // sqrt(fuse × growth) = sqrt(2_000_000 × 20_000) = 200,000.
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576 };
  expect(autoCompactAt(cfg)).toBe(200_000);
  // Not just below the window — below the fuse-derived ceiling too.
  expect(autoCompactAt(cfg)).toBeLessThan(300_000);
  expect(autoCompactAt(cfg)).toBeGreaterThan(167_000); // a 1M window still gets more room than a 200K one
});

test("autoCompactAt: cap follows an explicit budgetTokens", () => {
  // Raise the fuse and the reachable line rises with it (sqrt(B × g)).
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576, budgetTokens: 5_000_000 };
  expect(autoCompactAt(cfg)).toBe(reachableCompactCap(5_000_000));
  expect(autoCompactAt(cfg)).toBe(316_227);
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

// --- Reachability: the line must fire inside one run, before the fuse ---

/**
 * A provider that behaves like a long coding run: every turn issues a few tool
 * calls whose results add ~growthTokens in total, and bills the context it was
 * handed (what a real provider charges). After `maxTurns` it calls done().
 *
 * Several results per turn rather than one huge message matters: compaction
 * keeps the newest 8 messages, so a single 40K message per turn would leave a
 * 320K tail above the line and thrash. Real turns look like this — a couple of
 * reads/greps plus a little assistant text.
 */
class GrowingProvider implements Provider {
  turns = 0;
  billed = 0;
  constructor(
    private readonly growthTokens: number,
    private readonly maxTurns: number,
    private readonly callsPerTurn = 4,
  ) {}
  async *chat(messages: ChatMessage[]): AsyncIterable<StreamEvent> {
    this.turns++;
    const context = estimateMessagesTokens(messages);
    this.billed += context; // billed input for this turn
    if (this.turns > this.maxTurns) {
      yield { kind: "usage", usage: { tokens: context, input: context, output: 0 } };
      yield { kind: "done", summary: "done" };
      return;
    }
    yield { kind: "usage", usage: { tokens: context, input: context, output: 0 } };
    // Declare then call, like the real provider — without the assistant
    // declaration compact()'s pair invariant cannot cut anything before the
    // kept tail (all that is left is tool results).
    const callIds = Array.from({ length: this.callsPerTurn }, (_, i) => `t${this.turns}-${i}`);
    yield {
      kind: "message",
      message: {
        role: "assistant",
        content: "",
        toolCalls: callIds.map((id, i) => ({ id, name: "bigread", args: JSON.stringify({ n: i }) })),
      },
    };
    for (let i = 0; i < this.callsPerTurn; i++) {
      yield { kind: "tool_call", toolName: "bigread", args: { n: i }, callId: callIds[i] };
    }
  }
}

/** A read-like tool returning ~chunkTokens of text per call. */
function bigReadTool(chunkTokens: number): Tool {
  const unit = "lorem ipsum dolor sit amet, consectetur adipiscing elit. ";
  const perUnit = estimateTokens(unit);
  const body = unit.repeat(Math.max(1, Math.round(chunkTokens / perUnit)));
  return {
    name: "bigread",
    description: "test tool: returns a large chunk of text",
    parameters: { type: "object", properties: { n: { type: "number" } } },
    defaultPermission: "allow",
    execute: () => ({ ok: true, output: body }),
  };
}

interface SimRun {
  state: string;
  error?: string;
  compactions: number;
  spendAtFirstCompaction: number | null;
  totalBilled: number;
  turns: number;
}

async function simulate(opts: {
  growthTokens: number;
  maxTurns: number;
  fuse: number;
  compactAtTokens: number;
  contextMaxTokens?: number;
}): Promise<SimRun> {
  const callsPerTurn = 4;
  const provider = new GrowingProvider(opts.growthTokens, opts.maxTurns, callsPerTurn);
  const registry = new ToolRegistry();
  registry.register(bigReadTool(Math.round(opts.growthTokens / callsPerTurn)));
  let compactions = 0;
  let spendAtFirstCompaction: number | null = null;
  const loop = new AgentLoop({
    cwd: "/tmp",
    provider,
    tools: registry,
    autoApproveAsk: true,
    maxTokens: opts.fuse,
    compactAtTokens: opts.compactAtTokens,
    contextMaxTokens: opts.contextMaxTokens,
    hooks: {
      onEvent: (ev) => {
        if (ev.type !== "context_truncated") return;
        compactions++;
        if (spendAtFirstCompaction === null) spendAtFirstCompaction = provider.billed;
      },
    },
  });
  const out = await loop.run("grow the context");
  return {
    state: out.state,
    error: out.error,
    compactions,
    spendAtFirstCompaction,
    totalBilled: provider.billed,
    turns: provider.turns,
  };
}

test("default DeepSeek config: compaction fires before the 2M spend fuse", async () => {
  // The numbers come from the real config path, not hand-copied constants.
  const cfg: Config = {
    ...DEFAULT_CONFIG,
    model: "deepseek-chat",
    contextWindow: inferContextWindow("deepseek-chat"),
  };
  const fuse = budgetTokensFor(cfg);
  const line = autoCompactAt(cfg);
  expect(fuse).toBe(2_000_000);
  expect(line).toBe(200_000);

  for (const growth of [20_000, 40_000, 60_000]) {
    const run = await simulate({ growthTokens: growth, maxTurns: 12, fuse, compactAtTokens: line });
    // 1. compaction actually fired
    expect(run.compactions).toBeGreaterThan(0);
    // 2. it fired with the fuse still in hand — not in the same turn the fuse
    //    would have ended the run (measured: 1.10M / 0.70M / 0.30M of 2M)
    expect(run.spendAtFirstCompaction).not.toBeNull();
    expect(run.spendAtFirstCompaction!).toBeLessThan(fuse);
    // 3. the run finished normally instead of dying on the fuse, and the whole
    //    12-turn run stayed inside the fuse (a compaction that freed nothing
    //    would have blown past it)
    expect(run.state).toBe("DONE");
    expect(run.totalBilled).toBeLessThan(fuse);
  }
});

test("the old 1,015,576 line spends 25.8M before it could fire", () => {
  // Why the window formula is not enough: reaching L tokens with steady growth
  // g costs about L²/(2g) of spend. Both sides come from the real helpers.
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576 };
  const fuse = budgetTokensFor(cfg);
  const oldLine = 1_048_576 - 20_000 - 13_000;
  const spendToReach = (oldLine * oldLine) / (2 * AUTOCOMPACT_GROWTH_PER_TURN);
  expect(Math.round(spendToReach)).toBe(25_784_865);
  expect(spendToReach).toBeGreaterThan(fuse * 12);
  // The capped line costs less than the fuse to reach, with half of it left.
  const capped = autoCompactAt(cfg);
  expect((capped * capped) / (2 * AUTOCOMPACT_GROWTH_PER_TURN)).toBeLessThanOrEqual(fuse / 2);
});

test("a hand-wired unreachable compactAtTokens is capped by the loop, not ignored", async () => {
  // Safety net: a library caller that passes the raw window line must still
  // compact (the loop caps it) instead of silently re-sending history forever.
  const cfg = { ...DEFAULT_CONFIG, contextWindow: 1_048_576 };
  const fuse = budgetTokensFor(cfg);
  const run = await simulate({ growthTokens: 40_000, maxTurns: 12, fuse, compactAtTokens: 1_015_576 });
  expect(run.compactions).toBeGreaterThan(0);
  expect(run.state).toBe("DONE");
});
