/**
 * Print-mode argv. `-p` / `--print` select the mode the CLI already uses
 * for a positional task; `--model` overrides config.model for this run.
 */

export interface TaskArgs {
  task: string;
  model?: string;
  plan: boolean;
  judge: boolean;
}

export function parseTaskArgs(args: string[]): TaskArgs {
  const rest: string[] = [];
  let model: string | undefined;
  let plan = false;
  let judge = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // Mode flags only count before the task starts, so an unquoted task like
    // `git log -p` keeps its `-p` instead of losing it to flag parsing.
    const beforeTask = rest.length === 0;
    if ((a === "-p" || a === "--print") && beforeTask) continue;
    if (a === "--plan" && beforeTask) {
      plan = true;
      continue;
    }
    if (a === "--judge" && beforeTask) {
      judge = true;
      continue;
    }
    if (a === "--model") {
      const next = args[i + 1];
      if (next !== undefined) {
        model = next;
        i++;
      }
      continue;
    }
    if (a.startsWith("--model=")) {
      model = a.slice("--model=".length);
      continue;
    }
    rest.push(a);
  }
  return { task: rest.join(" ").trim(), model, plan, judge };
}
