# design-gemini-provider

状态：**已实现**（2026-12-10）

证据：`bun test` 295 pass / 0 fail（33 files，829 expects）；`bun run build` 成功；`bunx tsc --noEmit` 0 错误。
默认配置（不写 baseUrl）`bun ./dist/chita -p "回复两个字：通了"` → `DONE | 回复“通了”`（真实 DeepSeek）。
Gemini：`baseUrl` 为 `https://generativelanguage.googleapis.com/v1beta/openai`，`--model gemini-3.5-flash-lite`，走 `https_proxy=http://127.0.0.1:7897`，真实请求 → `DONE`，summary 含「通了」。任务书里的 `google/gemini-3.5-flash-lite` 在该端点 404（ListModels 的 id 不带 `google/` 前缀）。
Kimi：真实 key 打到 `https://api.moonshot.cn/v1` 返回 401 `invalid_authentication_error`（端点已不是 DeepSeek，key 本身无效）。本地 mock 把 config 的 baseUrl 设成 `127.0.0.1`，请求落在 `{base}/v1/chat/completions`，model 为 `moonshot-v1-8k`，`DONE | 通了`。

## 目标

让 chita 支持 Google Gemini（走它的 OpenAI 兼容端点
`https://generativelanguage.googleapis.com/v1beta/openai`），与现有
DeepSeek / Kimi / GLM / Ollama 并列。

## 现状（2026-12-07 recon）

1. `~/.chita/config.json` 只有 `provider / model / permissionDefault / maxTokensPerTask`。
2. `packages/cli/src/config.ts` 的 `CONFIG_KEYS` 白名单
   `["provider","model","permissionDefault","contextWindow","budgetTokens","compactTokens","compactRatio"]`
   —— **没有 baseUrl**，所以 setup 选出来的端点存不下来。
3. `packages/cli/src/setup.ts` 的 `PROVIDERS` 有
   deepseek / kimi / glm / ollama / custom，**没有 gemini**。
4. `packages/tui/src/index.ts` 两处**硬编码** `baseUrl: "https://api.deepseek.com/v1"`：
   - 第 154 行 `makeProvider()`
   - 第 1014 行（第二处构造点）

### 由此暴露的既有 bug

setup 选了 `kimi` / `glm` / `ollama` 之后，`runSetup()` 只把 key 写进
`~/.chita/.env`，端点信息丢弃；TUI 仍连 deepseek。**选非 deepseek 的 provider 实际不生效。**
加 gemini 必须一起修，否则同样无效。

## 改动清单

### 1. `packages/cli/src/config.ts`

- `Config` 类型加可选 `baseUrl?: string`。
- `CONFIG_KEYS` 加 `"baseUrl"`（白名单之外一律丢弃的规则不变）。
- `DEFAULT_CONFIG` 保持不带 baseUrl（由解析函数兜底默认 deepseek）。

新增一个解析函数，避免两处硬编码继续漂移：

```ts
export const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
export function baseUrlFor(cfg: Config): string {
  const v = (cfg.baseUrl ?? "").trim();
  return v || DEFAULT_BASE_URL;
}
```

### 2. `packages/cli/src/setup.ts`

- `PROVIDERS` 追加：

```ts
{ id: "gemini", label: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-3.5-flash-lite" },
```

- `runSetup()` 选完 provider 后把 `baseUrl` 与 `defaultModel` 一起写进 config
  （`cfg.provider = "openai-compatible"` 保持不变，复用现有 provider 实现）。
- 自定义 provider（`id === "custom"`）交互输入 baseUrl 时同样落盘。

### 3. `packages/tui/src/index.ts`

两处 `baseUrl: "https://api.deepseek.com/v1"` 改为 `baseUrl: baseUrlFor(cfg)`，
从 `../../cli/src/config.ts` 引入。

### 4. `packages/evals/src/cli.ts`（可选）

`--base-url` 默认值改用 `DEFAULT_BASE_URL`，与上面同一常量，消灭第三处硬编码。
本次可不改，仅记录。

## 代理注意（Gemini 专属）

- Gemini 端点在大陆不通，必须走代理。
- **Bun 的 fetch 会读 `https_proxy` / `http_proxy` 环境变量**（与 Node 不同——Pi / OMP 需要
  `NODE_USE_ENV_PROXY=1`，Bun 不需要）。
- 推论：跑 chita + gemini 时进程环境里要有 `https_proxy=http://127.0.0.1:7897`；
  跑 deepseek 时不要带（国内直连更快）。
- 建议在 `~/.zshrc` 加一个包装（与现有 `agy()` / `pig()` 一致的做法）：

```bash
chita-gemini() {
  NODE_OPTIONS= CHITA_API_KEY="$(grep -E '^GEMINI_API_KEY=' ~/.hermes/.env | head -1 | cut -d= -f2-)" \
  https_proxy="http://127.0.0.1:7897" http_proxy="http://127.0.0.1:7897" \
  bun ~/projects/chita-agent/dist/chita "$@"
}
```

（`dist/chita` 是 `bun build --target=bun` 产物，必须 `bun ./dist/chita` 运行，见 AGENTS.md。）

## 验证计划

1. `env -u http_proxy -u https_proxy ... NO_PROXY='*' bun test` —— 0 fail。
2. `bun run build` 成功。
3. 默认配置回归：`bun ./dist/chita -p "回复两个字：通了"` 仍走 deepseek 并成功（证明默认值没被改坏）。
4. gemini 路径：config 写 `baseUrl` + gemini key，
   `https_proxy=... bun ./dist/chita -p --model google/gemini-3.5-flash-lite "回复：通了"`。
5. 顺带回归 kimi：config 写 kimi 的 baseUrl + key，确认请求真的打到 moonshot（此前是假生效）。

## 风险

- 白名单加 `baseUrl` 后，config.json 里若被写入脏值会直接影响每次请求 —— 由 `baseUrlFor()` 的
  trim + 空值兜底控制，非法值仍会打到远端失败，但不会静默改默认。
- `provider` 字段语义不变（仍是 `openai-compatible`），避免影响既有判分支的逻辑。

## 实施时补上的两处（原清单没有）

1. `packages/cli/src/index.ts` 也有两处硬编码端点（`--print` 的 worker 和 judge）。验证命令走的是 `bun ./dist/chita`，所以这里同样改成 `baseUrlFor`。`-p` / `--model` 以前会被拼进任务文本，现在按验证命令解析。
2. Gemini 拒绝「不以 user 结尾」的请求（`Requests ending with a model turn are not supported`）。done 门的 system 消息、以及 tool 结果之后的下一轮都会踩中。`messagesForEndpoint` 只在 host 为 `generativelanguage.googleapis.com` 时把结尾改成 user 轮次，DeepSeek 的请求体不变。

## 未做

- 未改 `~/.chita/config.json`（e2e 临时写过 baseUrl，已按原字节还原）。
- 未改 `docs/design-remote-voice-bridge.md`。
- 未 push。
- API key 运行时仍只读 `CHITA_API_KEY`（环境变量或 `~/.chita/.env`），没有按 provider 拆 key。setup 里「导入 Hermes key」仍读 `DEEPSEEK_API_KEY`，那是可选项，不是运行时绑定。
