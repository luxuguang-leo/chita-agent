/**
 * chita first-run setup — interactive API key configuration.
 *
 * When no CHITA_API_KEY is found (env or ~/.chita/.env), guide the user like
 * other agents (Claude Code /login, codex login): pick a provider, paste the
 * key, write ~/.chita/.env. Mirrors the "select model, input API key" flow.
 */

import { chmodSync, mkdirSync, writeFileSync, readFileSync, readSync } from "node:fs";
import { dirname } from "node:path";
import { CONFIG_DIR, DEFAULT_CONFIG, loadConfig } from "./config.ts";

export interface ProviderChoice {
  id: string;
  label: string;
  baseUrl: string;
  defaultModel: string;
}

/** OpenAI-compatible providers (chita speaks this protocol). */
export const PROVIDERS: ProviderChoice[] = [
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-v4-flash" },
  { id: "kimi", label: "Kimi (Moonshot)", baseUrl: "https://api.moonshot.cn/v1", defaultModel: "moonshot-v1-8k" },
  { id: "glm", label: "GLM (Zhipu)", baseUrl: "https://open.bigmodel.cn/api/paas/v4", defaultModel: "glm-4-flash" },
  { id: "ollama", label: "Ollama (local)", baseUrl: "http://localhost:11434/v1", defaultModel: "llama3" },
  { id: "custom", label: "Custom (OpenAI-compatible)", baseUrl: "", defaultModel: "" },
  { id: "gemini", label: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-3.5-flash-lite" },
];

/** Secret-looking keys must never be written back to config.json, even if a
 *  previous hand edit left one there. Everything else is preserved. */
const SECRET_KEY_RE = /^(api[-_]?key|token|secret|password|authorization)$/i;

/** Pure: fold a provider choice into a config object.
 *  `provider` stays `openai-compatible` (the only implementation).
 *  A non-empty baseUrl is stored as given; a blank one is removed so
 *  baseUrlFor() falls back to DeepSeek instead of keeping a stale endpoint. */
export function applyProviderToConfig(
  existing: Record<string, unknown>,
  choice: ProviderChoice,
  overrides?: { baseUrl?: string; model?: string }
): Record<string, unknown> {
  const baseUrl = (overrides?.baseUrl ?? choice.baseUrl).trim();
  const model = (overrides?.model ?? choice.defaultModel).trim();
  const safe = Object.fromEntries(
    Object.entries(existing).filter(([k]) => !SECRET_KEY_RE.test(k))
  );
  const next: Record<string, unknown> = {
    ...safe,
    provider: "openai-compatible",
    model: model || existing.model,
  };
  if (baseUrl) next.baseUrl = baseUrl;
  else delete next.baseUrl;
  return next;
}

/** Read-modify-write config.json with the chosen provider's endpoint and model. */
export function persistProviderChoice(
  cfgPath: string,
  choice: ProviderChoice,
  overrides?: { baseUrl?: string; model?: string }
): Record<string, unknown> {
  let existing: Record<string, unknown> = { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf-8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    // missing or unreadable — start from defaults
  }
  const next = applyProviderToConfig(existing, choice, overrides);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(next, null, 2) + "\n");
  return next;
}

/** Interactive setup: choose provider, paste key, write ~/.chita/.env. */
export async function runSetup(): Promise<{ ok: boolean; message: string }> {
  // Ensure the terminal cursor is visible — a hidden cursor (e.g. left over
  // from a previous fullscreen app) makes the input position invisible
  // (user report: "no visible input cursor — looked like there was nowhere to type").
  process.stdout.write("\x1b[?25h");

  // bun's stream/readline stdin events are unreliable for piped input;
  // read synchronously (works for both TTY line input and piped stdin).
  const fd = 0;
  let syncBuf = "";
  const readLineSync = (): string => {
    for (;;) {
      const nl = syncBuf.indexOf("\n");
      if (nl !== -1) {
        const line = syncBuf.slice(0, nl).replace(/\r$/, "");
        syncBuf = syncBuf.slice(nl + 1);
        return line;
      }
      const chunk = Buffer.alloc(4096);
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) return syncBuf; // EOF — return what we have
      syncBuf += chunk.toString("utf8", 0, n);
    }
  };
  // Prominent prompt: bright/underlined marker + cursor-show, so the input
  // position is obvious even if the terminal cursor doesn't blink visibly.
  const question = (q: string): Promise<string> => {
    process.stdout.write(`\x1b[?25h\x1b[1;36m${q}\x1b[0m`);
    return Promise.resolve(readLineSync());
  };

  // Masked secret input: raw mode, echo '*' per char, support backspace,
  // Ctrl+U (clear line), and pasted content. Falls back to plain line read
  // on non-TTY (piped) stdin. (Leo: pasting the key showed plaintext.)
  const isTTY = process.stdin.isTTY === true;
  const readSecretSync = (): string => {
    if (!isTTY) return readLineSync();
    const prevRaw = process.stdin.isRaw ?? false;
    process.stdin.setRawMode?.(true);
    let secret = "";
    for (;;) {
      const b = Buffer.alloc(1);
      const n = readSync(fd, b, 0, 1, null);
      if (n <= 0) break; // EOF
      const c = b.toString("utf8");
      if (c === "\n" || c === "\r") break; // Enter
      if (c === "\u0003") { process.stdout.write("\n"); process.stdin.setRawMode?.(prevRaw); throw new Error("aborted"); }
      if (c === "\u007f" || c === "\b") { // backspace
        if (secret.length > 0) {
          secret = secret.slice(0, -1);
          process.stdout.write("\b \b");
        }
        continue;
      }
      if (c === "\u0015") { // Ctrl+U: clear line
        process.stdout.write("\r\u001b[K");
        process.stdout.write("\x1b[?25h\x1b[1;36m  API key: \x1b[0m");
        secret = "";
        continue;
      }
      // bracketed paste: \x1b[200~ ... \x1b[201~ — strip markers, echo once
      if (c === "\u001b") {
        // consume escape sequence (single char read: gather the rest)
        let esc = "\u001b";
        while (esc.length < 4) {
          const e = Buffer.alloc(1);
          const en = readSync(fd, e, 0, 1, null);
          if (en <= 0) break;
          esc += e.toString("utf8");
          if (esc.endsWith("~")) break;
        }
        if (esc.startsWith("\u001b[200~")) {
          // paste start marker — subsequent chars are content until [201~
          for (;;) {
            const p = Buffer.alloc(1);
            const pn = readSync(fd, p, 0, 1, null);
            if (pn <= 0) return secret;
            const pc = p.toString("utf8");
            if (pc === "\u001b") {
              let pend = "\u001b";
              while (!pend.endsWith("~") && pend.length < 8) {
                const pe = Buffer.alloc(1);
                const pen = readSync(fd, pe, 0, 1, null);
                if (pen <= 0) break;
                pend += pe.toString("utf8");
              }
              if (pend.includes("201~")) break;
              secret += pend;
              process.stdout.write("*".repeat(pend.length));
              continue;
            }
            if (pc === "\r" || pc === "\n") continue; // paste may contain newlines
            secret += pc;
            process.stdout.write("*");
          }
          continue;
        }
        // other escape (arrow etc): ignore
        continue;
      }
      secret += c;
      process.stdout.write("*");
    }
    process.stdout.write("\n");
    process.stdin.setRawMode?.(prevRaw);
    return secret;
  };

  // Reuse existing provider/model from config.json if present — don't re-ask
  // what's already configured (user report: "re-entering still asks me to pick a model and API key").
  // Only the API key is strictly required each time.
  const existing = loadConfig();
  const hasModel = existing.model && existing.model !== "deepseek-chat"; // default = unconfigured

  if (hasModel) {
    // configured model — the missing piece is just the key credential
    console.log(
      `✓ model configured: ${existing.model}\n` +
        `  (change via ~/.chita/config.json)\n` +
        `\n` +
        `chita needs an API key to run tasks — the key is a credential,\n` +
        `stored only in ~/.chita/.env (never in config.json). It's missing.\n` +
        `\n` +
        `Get a key: https://platform.deepseek.com\n`
    );
  } else {
    // no model configured — full first-run setup
    console.log(
      "\nYou haven't configured chita yet. Setup takes 30 seconds:\n" +
        "1. choose a provider\n" +
        "2. paste your API key (credential — stored only in ~/.chita/.env)\n" +
        `   get one: https://platform.deepseek.com\n`
    );
  }

  let provider: ProviderChoice;
  let model: string;
  let chosenBase: string;

  if (hasModel) {
    // Match a catalog provider so re-running setup backfills the endpoint
    // that an older setup dropped. An unrecognized model keeps whatever
    // baseUrl is already on disk instead of being rewritten to DeepSeek.
    const known = PROVIDERS.find((p) => p.id !== "custom" && p.defaultModel === existing.model);
    if (known) {
      provider = known;
      chosenBase = known.baseUrl;
    } else {
      provider = {
        id: "custom",
        label: existing.model,
        baseUrl: existing.baseUrl ?? "",
        defaultModel: existing.model,
      };
      chosenBase = existing.baseUrl ?? "";
    }
    model = existing.model;
  } else {
    // 1. provider
    console.log("Choose a provider:");
    PROVIDERS.forEach((p, i) => console.log(`  ${i + 1}. ${p.label}${p.baseUrl ? ` (${p.baseUrl})` : ""}`));
    const provRaw = (await question(`  [1-${PROVIDERS.length}]: `)).trim();
    const provIdx = Number(provRaw) - 1;
    provider = PROVIDERS[provIdx] ?? PROVIDERS[0];
    console.log(`→ ${provider.label}\n`);

    // 2. base URL (custom only)
    chosenBase = provider.baseUrl;
    if (provider.id === "custom" && !chosenBase) {
      chosenBase = (await question("  Base URL (e.g. https://api.example.com/v1): ")).trim() || chosenBase;
    }

    // 3. model
    model = provider.defaultModel;
    if (!model) {
      model = (await question("  Model name: ")).trim();
    }
  }

  // 4. API key — masked (echoes *, never plaintext; Leo: pasting showed it).
  //    Offer importing Hermes' key on explicit choice (Leo has no own key;
  //    import once -> permanent, no further prompts).
  const hermesEnv = `${process.env.HOME}/.hermes/.env`;
  let hermesKey: string | null = null;
  try {
    const raw = readFileSync(hermesEnv, "utf-8");
    hermesKey = raw.match(/^DEEPSEEK_API_KEY=(.+)$/m)?.[1]?.trim() ?? null;
  } catch {
    hermesKey = null;
  }
  if (hermesKey) {
    process.stdout.write(
      "\x1b[?25h\x1b[1;36m  API key: \x1b[0m\x1b[2m(paste your own, or type \x1b[0m\x1b[1mh\x1b[0m\x1b[2m to import Hermes' key)\x1b[0m\n"
    );
  } else {
    process.stdout.write("\x1b[?25h\x1b[1;36m  API key: \x1b[0m");
  }
  let key = "";
  try {
    key = (await Promise.resolve(readSecretSync())).trim();
  } catch {
    return { ok: false, message: "setup aborted" };
  }
  if (key === "h" && hermesKey) {
    key = hermesKey; // explicit user choice to share Hermes' credential
  } else if (key === "h" && !hermesKey) {
    return { ok: false, message: "no Hermes key found at ~/.hermes/.env" };
  }
  if (!key) {
    return { ok: false, message: "no API key provided — setup aborted" };
  }

  // 5. write ~/.chita/.env (chita's own key file; NOT hermes')
  mkdirSync(CONFIG_DIR, { recursive: true });
  const envPath = `${CONFIG_DIR}/.env`;
  // 0600: the key is a credential, not world-readable config. mode only
  // applies on create, so chmod as well when the file already exists.
  writeFileSync(envPath, `CHITA_API_KEY=${key}\n`, { mode: 0o600 });
  chmodSync(envPath, 0o600);
  // Endpoint and model land in config.json. Previously only the key was
  // written, so kimi/glm/ollama (and now gemini) never left DeepSeek.
  persistProviderChoice(`${CONFIG_DIR}/config.json`, provider, { baseUrl: chosenBase, model });

  return {
    ok: true,
    message: `configured: ${provider.label} / ${model}\nkey saved to ${envPath} (chita's own, independent of Hermes)`,
  };
}
