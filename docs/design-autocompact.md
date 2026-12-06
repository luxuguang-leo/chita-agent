# Design: auto-compact at a model-window threshold

Status: **已实现**（`bun test` 286 pass / 0 fail，`bun run build` 成功；`tsc -p tsconfig.json --noEmit` 只报未改动 vendor 文件 `packages/tui/vendor/keys.ts` 的既有 TS2589，本次改动文件无报错）

## 策略

压缩点跟着模型的 `contextWindow` 走，但只在窗口公式给出的位置上当一条**上限**用 —— 真正决定
触发的是「单次 run 够得着」这条约束。

### 哪段照抄 Claude Code，哪段是 chita 自己的

| 出处 | 内容 |
|---|---|
| Claude Code `autoCompact.ts` | 回复预留 20,000、缓冲 13,000 |
| chita 自己的 | 两者都再按窗口的 25% 封顶（16K 窗口不至于算成负数）、`compactRatio`、以及下面的可达性上限 |

```
outputReserve = min(20_000, floor(contextWindow × 0.25))   ← 20_000 来自 CC，25% 是 chita 的
effective     = contextWindow - outputReserve
buffer        = min(13_000, floor(effective × 0.25))       ← 13_000 来自 CC，25% 是 chita 的
threshold     = effective - buffer
threshold     = min(threshold, sqrt(budgetTokens × 20_000))  ← chita 自己的可达性上限
```

200K 窗口得到 167,000，和 Claude Code 的 `effective - 13_000` 一致。128K 得到 98,072，16K 得到 9,217。

`compactRatio` 是 **0–1 的比例**（`floor(effective × ratio)`），不是 Claude Code 的 0–100 百分比；
显式 `compactTokens` 是绝对 token 上限。两者都只能把触发点提前，抬不高。

### 可达性上限（这次补的那条）

只看窗口公式会得到一个永远不会触发的数：1M 窗口算出来 1,015,576，而同一个 run 的花费熔断
（`budgetTokensFor`，默认 2,000,000）会先结束 run。每轮都要把整段上下文重发一遍，所以稳定增长
`g` 下 N 轮累计花费约 `g·N²/2`，上下文是 `g·N`；要在熔断前摸到 `L`：

```
L² / (2g) ≤ B/2      →      L ≤ sqrt(B × g)
```

默认 DeepSeek（B = 2,000,000，g = 20,000）得到 **200,000**，是窗口的 19%。
`g = 20,000` 取的是 review 自己列的三种增速里最慢的一档（每轮两次 4,096 字符工具结果，约 4–5K；
一轮四次并行读文件约 20K），最慢的那档决定了线必须压到多低。

`sqrt(2·B·g)` = 282,842 是硬上界：那一点上压缩和熔断同时发生，run 压完立刻死掉，不算「熔断之前触发」。
两条界都远低于 1,015,576，所以大窗口实际是由这个上限说话；200K 及更小的窗口在自己的预算下
上限是 178,885 以上，压不到 Claude Code 那条线，行为不变。

这个上限在两处都生效：`config.autoCompactAt()` 算出来的线，和 `AgentLoop` 构造时收到的
`compactAtTokens`/`contextMaxTokens`。后者是保险 —— 库调用方手写一个够不着的数，也不会静默地
永远不压缩。

## 实测：压缩先于熔断

`packages/cli/src/config.test.ts` 里用默认配置（`deepseek-chat` → 1,048,576 窗口 → 2,000,000 熔断、
200,000 压缩线）跑一个「每轮四次约 5K 的工具结果、按真实上下文计费」的假 provider：

| 每轮增长 | 第一次压缩时的累计花费 | 占 2M 熔断 | 结局 |
|---|---|---|---|
| 20,000 | 1,101,444 | 55% | DONE |
| 40,000 | 699,909 | 35% | DONE |
| 60,000 | 300,060 | 15% | DONE |

同一套算术下，旧的 1,015,576 线要花掉 25,784,865 token（熔断的 12.9 倍）才能摸到 —— 永远轮不到压缩。

## 涉及文件

- `packages/agent/src/compact-line.ts` — `reachableCompactCap`、`AUTOCOMPACT_GROWTH_PER_TURN`
- `packages/agent/src/compact-line.test.ts`
- `packages/cli/src/config.ts` — `autoCompactAt`（窗口公式 + 可达性上限）、`compactRatio`
- `packages/cli/src/config.test.ts` — 上限值与「压缩先于熔断」的模拟
- `packages/cli/src/index.ts`、`packages/tui/src/index.ts` — 传 `compactAtTokens`
- `packages/agent/src/loop.ts` — `compactAtTokens` 以比例 1 作为压缩线，并再套一次上限
- `packages/agent/src/workflow.ts`、`subagent.ts`、`packages/evals/src/index.ts` — 接上同一条线
- `AGENTS.md` — 关键语义那一行
