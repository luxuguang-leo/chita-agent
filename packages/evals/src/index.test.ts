/**
 * evals runner tests — discovery + verify-only mode
 *
 * Uses the real evals/cases directory (M0 artifacts). Expectation:
 * - e01/e03/e05/e06/e08: read-only cases FAIL in verify-only mode because
 *   env/answer.json is absent (agent never ran) — correct: verifier asserts
 *   agent artifacts
 * - e02/e04/e07: fix-bug cases FAIL because fixtures are unfixed — correct
 *
 * This proves the runner wiring, not case outcomes.
 */

import { test, expect } from "bun:test";
import { discoverCases, runVerifier, runEvals } from "./index.ts";
import type { Provider, StreamEvent } from "@chita/agent/src/loop.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CASES_ROOT = resolve(import.meta.dir, "../../../evals/cases");

test("discovers exactly the 8 M0 cases", () => {
  const cases = discoverCases(CASES_ROOT);
  expect(cases.length).toBe(8);
  const ids = cases.map((c) => c.id).sort();
  expect(ids).toEqual([
    "e01-read-project",
    "e02-edit-file",
    "e03-run-test",
    "e04-fix-bug",
    "e05-git-log",
    "e06-grep-search",
    "e07-consistent-edit",
    "e08-verify-output",
  ]);
});

test("every case has a verifier", () => {
  const cases = discoverCases(CASES_ROOT);
  for (const c of cases) expect(c.hasVerifier).toBe(true);
});

test("verify-only: read-only cases fail without agent answer.json", () => {
  const cases = discoverCases(CASES_ROOT);
  const e01 = cases.find((c) => c.id === "e01-read-project")!;
  const { exit, output } = runVerifier(e01);
  expect(exit).not.toBe(0);
  expect(output).toContain("answer.json");
});

test("verify-only: fix-bug cases fail on unfixed fixtures", () => {
  const cases = discoverCases(CASES_ROOT);
  const e02 = cases.find((c) => c.id === "e02-edit-file")!;
  const { exit } = runVerifier(e02);
  expect(exit).not.toBe(0);
});

test("run mode: forwards the compaction line to the case loop (cur-20261206-003 #4)", async () => {
  // One throwaway case in a temp root: a 6K conversation must compact on the
  // second call when compactAtTokens is forwarded, and the run must reach the
  // verifier instead of re-sending history.
  const root = mkdtempSync(join(tmpdir(), "chita-eval-root-"));
  const caseDir = join(root, "c01-fixture");
  mkdirSync(join(caseDir, "verifier"), { recursive: true });
  writeFileSync(join(caseDir, "instruction.md"), "grow the context");
  writeFileSync(join(caseDir, "verifier", "check.ts"), "process.exit(0);\n");

  let compactions = 0;
  let calls = 0;
  const provider: Provider = {
    async *chat(): AsyncIterable<StreamEvent> {
      calls++;
      await new Promise((r) => setTimeout(r, 1));
      if (calls > 1) {
        yield { kind: "done", summary: "done" };
        return;
      }
      yield { kind: "message", message: { role: "assistant", content: "lorem ipsum ".repeat(2_600) } };
    },
  };

  const results = await runEvals({
    root,
    provider,
    compactAtTokens: 5_000,
    hooks: {
      onEvent: (ev) => {
        if (ev.type === "context_truncated") compactions++;
      },
    },
  });
  expect(results).toHaveLength(1);
  expect(results[0].error).toBeUndefined(); // agent finished, verifier ran
  expect(results[0].passed).toBe(true);
  expect(compactions).toBeGreaterThan(0);
});
