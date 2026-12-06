/**
 * compact-line tests — reachability bound for the auto-compact line
 *
 * The line is only real if one run can grow the conversation to it before the
 * per-run spend fuse (AgentLoop.maxTokens) ends the run: every turn re-sends
 * the whole conversation, so spending to reach L tokens with steady growth g
 * costs about L²/(2g). Requiring half the fuse in hand gives L ≤ sqrt(B·g).
 */

import { test, expect } from "bun:test";
import {
  AUTOCOMPACT_GROWTH_PER_TURN,
  reachableCompactCap,
} from "./compact-line.ts";

test("reachableCompactCap: default fuse gives 200,000 (19% of a 1M window)", () => {
  // sqrt(2_000_000 × 20_000) = 200,000 exactly
  expect(reachableCompactCap(2_000_000)).toBe(200_000);
  expect(reachableCompactCap(2_000_000, AUTOCOMPACT_GROWTH_PER_TURN)).toBe(200_000);
});

test("reachableCompactCap: monotone in the fuse, sublinear (sqrt)", () => {
  const small = reachableCompactCap(500_000);
  const big = reachableCompactCap(2_000_000);
  expect(big).toBeGreaterThan(small);
  // 4× the fuse → 2× the line, not 4×
  expect(reachableCompactCap(2_000_000)).toBeLessThan(reachableCompactCap(500_000) * 2 + 1);
});

test("reachableCompactCap: hard bound is sqrt(2·B·g) = 282,842 — the cap stays below it", () => {
  // Reachable with half the fuse spare vs the point where the fuse fires in the
  // same turn compaction would (the run compacts and immediately dies).
  const hard = Math.floor(Math.sqrt(2 * 2_000_000 * AUTOCOMPACT_GROWTH_PER_TURN));
  expect(hard).toBe(282_842);
  expect(reachableCompactCap(2_000_000)).toBeLessThan(hard);
});

test("reachableCompactCap: leaving half the fuse is arithmetic, not a comment", () => {
  const fuse = 2_000_000;
  const line = reachableCompactCap(fuse);
  const spendToReach = (line * line) / (2 * AUTOCOMPACT_GROWTH_PER_TURN);
  expect(spendToReach).toBeLessThanOrEqual(fuse / 2);
});

test("reachableCompactCap: 200K-window fuse sits above the Claude Code line (no change there)", () => {
  // 200K window → 1,600,000 fuse → 253,000 cap > 167,000 CC line: the cap only
  // binds for large windows, so Claude behaviour stays identical.
  expect(reachableCompactCap(1_600_000)).toBeGreaterThan(167_000);
});

test("reachableCompactCap: misconfigured fuse returns no cap instead of a 1-token line", () => {
  expect(reachableCompactCap(0)).toBe(Number.POSITIVE_INFINITY);
  expect(reachableCompactCap(-1)).toBe(Number.POSITIVE_INFINITY);
  expect(reachableCompactCap(Number.NaN)).toBe(Number.POSITIVE_INFINITY);
  expect(reachableCompactCap(2_000_000, 0)).toBe(Number.POSITIVE_INFINITY);
});
