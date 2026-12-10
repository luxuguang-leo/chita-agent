import { test, expect } from "bun:test";
import { parseTaskArgs } from "./print-args.ts";

test("-p is print mode and does not become part of the task", () => {
  expect(parseTaskArgs(["-p", "回复两个字：通了"])).toEqual({
    task: "回复两个字：通了",
    model: undefined,
    plan: false,
    judge: false,
  });
});

test("--model overrides the model and leaves the prompt", () => {
  expect(parseTaskArgs(["-p", "--model", "google/gemini-3.5-flash-lite", "回复：通了"])).toEqual({
    task: "回复：通了",
    model: "google/gemini-3.5-flash-lite",
    plan: false,
    judge: false,
  });
  expect(parseTaskArgs(["hello", "--model=kimi-k2"]).model).toBe("kimi-k2");
  expect(parseTaskArgs(["hello", "--model=kimi-k2"]).task).toBe("hello");
});

test("--plan and --judge still select those modes", () => {
  expect(parseTaskArgs(["--plan", "read this"]).plan).toBe(true);
  expect(parseTaskArgs(["--plan", "read this"]).task).toBe("read this");
  expect(parseTaskArgs(["--judge", "check it"]).judge).toBe(true);
});

test("mode flags after the task starts stay inside the task", () => {
  expect(parseTaskArgs(["git", "log", "-p"]).task).toBe("git log -p");
  expect(parseTaskArgs(["run", "--plan"]).task).toBe("run --plan");
});
