/**
 * baseUrl persistence + the provider actually calling that endpoint.
 * A hardcoded DeepSeek URL in makeWorkerProvider fails the two-server test.
 */

import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  baseUrlFor,
  configFromRaw,
  DEFAULT_BASE_URL,
  DEFAULT_CONFIG,
} from "./config.ts";
import { makeWorkerProvider } from "./provider.ts";
import { applyProviderToConfig, persistProviderChoice, PROVIDERS } from "./setup.ts";

test("baseUrl round-trips through the whitelist and drops unknown keys", () => {
  const raw = {
    provider: "openai-compatible",
    model: "moonshot-v1-8k",
    baseUrl: "https://api.moonshot.cn/v1",
    apiKey: "sk-should-not-load",
  };
  const cfg = configFromRaw(raw);
  expect(cfg.baseUrl).toBe("https://api.moonshot.cn/v1");
  expect("apiKey" in cfg).toBe(false);
  const again = configFromRaw(JSON.parse(JSON.stringify(cfg)) as Record<string, unknown>);
  expect(again.baseUrl).toBe(cfg.baseUrl);
  expect(baseUrlFor(again)).toBe("https://api.moonshot.cn/v1");
});

test("baseUrlFor: blank falls back, a dirty value is not rewritten", () => {
  expect(baseUrlFor({ ...DEFAULT_CONFIG })).toBe(DEFAULT_BASE_URL);
  expect(baseUrlFor({ ...DEFAULT_CONFIG, baseUrl: "" })).toBe(DEFAULT_BASE_URL);
  expect(baseUrlFor({ ...DEFAULT_CONFIG, baseUrl: "   " })).toBe(DEFAULT_BASE_URL);
  expect(baseUrlFor({ ...DEFAULT_CONFIG, baseUrl: "not a url" })).toBe("not a url");
  expect(baseUrlFor({ ...DEFAULT_CONFIG, baseUrl: "  http://evil.example/v1  " })).toBe("http://evil.example/v1");
});

test("kimi, glm, and ollama each persist their own baseUrl", () => {
  const dir = mkdtempSync(join(tmpdir(), "chita-setup-"));
  const cfgPath = join(dir, "config.json");
  for (const id of ["kimi", "glm", "ollama"] as const) {
    const choice = PROVIDERS.find((p) => p.id === id)!;
    persistProviderChoice(cfgPath, choice);
    const onDisk = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
    expect(onDisk.provider).toBe("openai-compatible");
    expect(onDisk.model).toBe(choice.defaultModel);
    expect(onDisk.baseUrl).toBe(choice.baseUrl);
    expect(baseUrlFor(configFromRaw(onDisk))).toBe(choice.baseUrl);
  }
});

test("gemini is in the catalog and a blank custom choice clears a stale baseUrl", () => {
  const gemini = PROVIDERS.find((p) => p.id === "gemini")!;
  expect(gemini.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
  expect(gemini.defaultModel).toBe("gemini-3.5-flash-lite");
  const custom = PROVIDERS.find((p) => p.id === "custom")!;
  const next = applyProviderToConfig(
    { provider: "openai-compatible", model: "old", baseUrl: "https://api.moonshot.cn/v1", permissionDefault: "allow" },
    custom,
    { baseUrl: "  ", model: "my-model" }
  );
  expect(next.baseUrl).toBeUndefined();
  expect(next.model).toBe("my-model");
  expect(next.permissionDefault).toBe("allow");
  expect(next.provider).toBe("openai-compatible");
});

function startMock(): { url: string; stop: () => void; requests: string[] } {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push(req.url);
      const chunk = {
        id: "1",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }],
      };
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true), requests };
}

test("makeWorkerProvider calls the baseUrl from config, and a new config changes it", async () => {
  const a = startMock();
  const b = startMock();
  try {
    const first = makeWorkerProvider({ ...DEFAULT_CONFIG, baseUrl: a.url }, "test-key");
    for await (const _ev of first.chat([{ role: "user", content: "hi" }])) {
      /* drain */
    }
    const second = makeWorkerProvider(
      { ...DEFAULT_CONFIG, baseUrl: b.url, model: "moonshot-v1-8k" },
      "test-key"
    );
    for await (const _ev of second.chat([{ role: "user", content: "hi" }])) {
      /* drain */
    }
    expect(a.requests).toEqual([`${a.url}/chat/completions`]);
    expect(b.requests).toEqual([`${b.url}/chat/completions`]);
    expect(a.requests[0]).not.toContain("api.deepseek.com");
    expect(b.requests[0]).not.toContain("api.deepseek.com");
  } finally {
    a.stop();
    b.stop();
  }
});

test("a non-string baseUrl falls back instead of throwing", () => {
  expect(baseUrlFor({ ...DEFAULT_CONFIG, baseUrl: 123 as unknown as string })).toBe(DEFAULT_BASE_URL);
});

test("persisting a provider drops secret-looking keys from existing config", () => {
  const choice = PROVIDERS.find((p) => p.id === "glm")!;
  const next = applyProviderToConfig(
    { provider: "openai-compatible", model: "old", permissionDefault: "allow", apiKey: "sk-should-not-load", token: "t" },
    choice
  );
  expect("apiKey" in next).toBe(false);
  expect("token" in next).toBe(false);
  expect(next.permissionDefault).toBe("allow");
});
