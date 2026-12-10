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
    if (a === "-p" || a === "--print") continue;
    if (a === "--plan") {
      plan = true;
      continue;
    }
    if (a === "--judge") {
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
