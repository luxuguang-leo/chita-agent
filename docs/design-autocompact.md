# Design: auto-compact at a model-window threshold

Status: **已实现**（`bun test` 271 pass / 0 fail，`bun run build` 成功）

## 策略

借鉴 Claude Code（`autoCompact.ts`）：压缩点跟着模型的 `contextWindow` 走，不另设固定 token 预算。

```
outputReserve = min(20_000, floor(contextWindow × 0.25))
effective      = contextWindow - outputReserve
buffer         = min(13_000, floor(effective × 0.25))
threshold      = effective - buffer
```

200K 窗口得到 167_000，和 Claude Code 的 `effective - 13_000` 一致。1,048,576 的 DeepSeek 窗口得到 1,015,576。

`compactRatio`（0–1，可选）只允许把触发点提前：`min(threshold, floor(effective × compactRatio))`。高于默认线的比例无效。显式 `compactTokens` 同样只作更低的绝对上限。

循环在每轮请求前已经调用 `ContextManager.compact()`。本地估算超过 `threshold` 就压缩。把绝对阈值以 `thresholdRatio: 1` 交给 ContextManager，避免再乘一次 0.9。

## 涉及文件

- `packages/cli/src/config.ts` — `autoCompactAt`，`compactRatio`
- `packages/cli/src/config.test.ts`
- `packages/cli/src/index.ts` — 传入 `compactAtTokens`
- `packages/tui/src/index.ts` — 同上
- `packages/agent/src/loop.ts` — `compactAtTokens` 以比例 1 作为压缩线
- `AGENTS.md` — 软上限那一行改成这条公式
