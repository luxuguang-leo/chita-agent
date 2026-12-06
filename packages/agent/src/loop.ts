/**
 * chita agent loop (v2.1 §2.2)
 *
 * State machine: IDLE → THINKING → TOOL_CALL → OBSERVING → THINKING → ... → DONE
 *              + ERROR / CANCELLED / WAITING_USER
 *
 * - done tool hard gate: only a successful done() call transitions to DONE;
 *   pure final text does NOT terminate — the loop injects
 *   "please call done, or continue using tools"
 * - steering: a message inserted between turns ("change direction",
 *   "don't touch that file yet")
 * - follow-up: a task appended when the agent was about to stop
 *   ("run the tests when you finish")
 * - Provider abstraction: chat() streams events; the loop drives it
 */

import { ToolRegistry, ToolContext, ToolResult } from "../../tools/src/index.ts";
import { registerBuiltinTools } from "../../tools/src/builtin.ts";
import type { TraceEvent } from "../../session/src/trace.ts";
import { ContextManager } from "./context.ts";
import { reachableCompactCap } from "./compact-line.ts";
import { classifyError } from "./errors.ts";
import { classify } from "./guardian.ts";
import { injectMemory, consolidateSessionMemory, RecurrenceGate } from "./memory.ts";

export type LoopState = "IDLE" | "THINKING" | "TOOL_CALL" | "OBSERVING" | "DONE" | "ERROR" | "CANCELLED" | "WAITING_USER";

export type ChatRole = "user" | "assistant" | "tool" | "reasoning" | "system";
export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Tool call name (role=tool) */
  name?: string;
  /** Tool call id (role=tool; OpenAI requires tool_call_id for tool messages) */
  toolCallId?: string;
  /** Tool calls declared by the assistant (OpenAI assistant message structure) */
  toolCalls?: { id: string; name: string; args: string }[];
}

export interface StreamEvent {
  kind: "message" | "tool_call" | "tool_result" | "done" | "usage";
  message?: ChatMessage;
  toolName?: string;
  args?: Record<string, unknown>;
  /** Tool call id (OpenAI tool_call_id; required when feeding results back) */
  callId?: string;
  result?: { ok: boolean; output?: string; error?: string };
  summary?: string;
  usage?: { tokens: number; input: number; output: number };
}

export interface ChatTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Provider {
  chat(
    messages: ChatMessage[],
    opts?: { signal?: AbortSignal; tools?: ChatTool[] }
  ): AsyncIterable<StreamEvent>;
}

export interface LoopHooks {
  /** Permission/audit interception (v2.1 §2.3) */
  beforeToolCall?(toolName: string, args: Record<string, unknown>, ctx: ToolContext): Promise<boolean>;
  /** M-next interactive approval (v2.1 §8.2): called when Guardian classifies
   *  a call as `ask` and autoApproveAsk is off. Return true to allow, false
   *  to deny. TUI renders a one-line `[tool] allow / deny` prompt; --print
   *  leaves it unset → deny (safe default, no TTY wait). */
  onPermissionRequest?(toolName: string, args: Record<string, unknown>, reason: string): Promise<boolean>;
  /** Post-execution interception: can rewrite/scrub the result (v2.1 F4 redaction) */
  afterToolCall?(
    toolName: string,
    result: { ok: boolean; output?: string; error?: string }
  ): { ok: boolean; output?: string; error?: string } | void;
  /** Live tool output chunk (async tool execution, T3). UI-only, ephemeral —
   *  NEVER persisted/replayed. TUI renders a tail window; --print ignores. */
  onToolOutput?(chunk: { toolName: string; callId?: string; chunk: string }): void;
  /** Called after each completed turn (for trace recording) */
  onEvent?(event: TraceEvent): void;
  /** Called on every streamed assistant message (UI/trace) */
  onAssistantMessage?(msg: ChatMessage): void;
  /** Called when the loop reaches DONE/ERROR/CANCELLED (M1.5 session_end hook) */
  onSessionEnd?(state: LoopState, summary?: string): void;
}

export type LoopMode = "build" | "plan";

export interface LoopOptions {
  cwd: string;
  provider: Provider;
  tools?: ToolRegistry;
  hooks?: LoopHooks;
  maxIterations?: number;
  /** Per-run token spend fuse (NOT the remaining context window): caps the
   *  cumulative prompt+completion tokens billed across this run()/continue().
   *  Production callers pass budgetTokensFor(cfg) here and compactAtTokens
   *  (autoCompactAt(cfg)) separately; real context overflow is still handled
   *  by compact/overflow recovery. Falls back to DEFAULT_MAX_TOKENS when
   *  unset (cur-057). */
  maxTokens?: number;
  /** Compaction ceiling for ContextManager when `compactAtTokens` is unset.
   *  Compaction triggers at 0.9×this value. Library/tests use it. Production
   *  passes `compactAtTokens` instead (the absolute auto-compact line).
   *  Capped at reachableCompactCap(maxTokens): a ceiling the run's own spend
   *  fuse beats would never fire. */
  contextMaxTokens?: number;
  /** Absolute auto-compact trigger (tokens). When set, ContextManager uses
   *  this count directly (thresholdRatio 1) — production passes
   *  autoCompactAt(cfg), which is already the Claude Code line
   *  (context window − output reserve − buffer) capped at what one run can
   *  reach. Do not also scale it by 0.9. The loop still applies the
   *  reachability cap, so an over-high value cannot silently disable
   *  compaction. */
  compactAtTokens?: number;
  /** M1 --print dev mode: auto-approve ask-level tools (write/bash) without a prompt.
   *  (v2.1 §2.3; WAITING_USER interactive approval is M1.5+)
   *  M-next three-branch semantics (cur-094): Guardian `deny` always blocks and
   *  Guardian `ask` always enters WAITING_USER — autoApproveAsk only applies to
   *  Guardian `allow`/unmatched calls. */
  autoApproveAsk?: boolean;
  /** M-next WAITING_USER approval timeout (ms, default 5 min). Expiry == deny
   *  and is recorded on the tape as a timeout. */
  permissionTimeoutMs?: number;
  /** build: full execution (default). plan: read-only analysis —
   *  write tools forbidden, bash requires explicit approval (opencode build/plan). */
  mode?: LoopMode;
  /** P1-2 memory wiring (v2.1 §2.7, cur-104): inject source-tagged memory as
   *  a fixed system block at session start (run() only, not re-injected after
   *  compaction) and consolidate recurring facts into MEMORY.md on DONE.
   *  Default OFF — eval/CI stability first; CLI opts in via CHITA_MEMORY=1,
   *  TUI defaults on (cur-104 Q3). */
  memory?: {
    enabled: boolean;
    /** Injection token budget (default DEFAULT_MEMORY_BUDGET = 800) */
    budgetTokens?: number;
    /** RecurrenceGate stats path (default ~/.chita/stats/recurrence.json) */
    recurrenceStatsPath?: string;
  };
  /** Abort signal: cancels the current turn (Ctrl+C in TUI). */
  signal?: AbortSignal;
}

const DEFAULT_MAX_ITERATIONS = 50;
/** Fallback ONLY for callers that don't pass maxTokens (tests/library use).
 *  Production callers (CLI/TUI) pass budgetTokensFor(cfg) as the spend fuse
 *  and compactAtTokens (autoCompactAt(cfg)) for compaction — see JSDoc
 *  above.
 *  Must adapt to the model, not a hardcoded 1M (cur-057). */
const DEFAULT_MAX_TOKENS = 1_000_000;

export class AgentLoop {
  state: LoopState = "IDLE";
  private messages: ChatMessage[] = [];
  private steers: string[] = [];
  private followUps: string[] = [];
  private iterations = 0;
  private tokensUsed = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private opts: LoopOptions;
  private contextManager: ContextManager;

  constructor(opts: LoopOptions) {
    this.opts = opts;
    if (!opts.tools) {
      const registry = new ToolRegistry();
      registerBuiltinTools(registry);
      this.tools = registry;
    } else {
      this.tools = opts.tools;
    }
    // Reachability (cur-20261206-003 finding 1): the compact line must be
    // reachable inside ONE run, otherwise the per-run spend fuse ends the run
    // first and compaction never fires. The cap is applied here as well as in
    // config.autoCompactAt so a library caller that wires either field by hand
    // still compacts instead of silently re-sending history forever.
    const spendFuse = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    const reachable = reachableCompactCap(spendFuse);
    this.contextManager = new ContextManager(
      opts.compactAtTokens != null
        ? { maxTokens: Math.min(opts.compactAtTokens, reachable), thresholdRatio: 1 }
        : { maxTokens: Math.min(opts.contextMaxTokens ?? spendFuse, reachable) },
    );
  }
  private tools: ToolRegistry;

  /** Inject a steering message (between turns). No-op once DONE. */
  steer(text: string): void {
    if (this.state === "DONE" || this.state === "CANCELLED" || this.state === "ERROR") return;
    this.steers.push(text);
  }

  /** Append a follow-up task (when the agent was about to stop). */
  followUp(text: string): void {
    if (this.state === "DONE" || this.state === "CANCELLED" || this.state === "ERROR") return;
    this.followUps.push(text);
  }

  /**
   * run = NEW session: resets messages to [{user: initialTask}] then runs.
   * (TUI must NOT use run for multi-turn — use continue(), cur-032.)
   */
  async run(initialTask: string): Promise<{ state: LoopState; summary?: string; error?: string }> {
    this.state = "THINKING";
    const task: ChatMessage = { role: "user", content: initialTask };
    if (this.opts.memory?.enabled) {
      // P1-2 (cur-104 Q2): one fixed system Memory block at session start —
      // placed AFTER the task so truncate's keep-first (user task) invariant
      // holds; not re-injected after compaction (avoid churn).
      const inj = injectMemory(this.opts.cwd, this.opts.memory.budgetTokens, { mode: this.opts.mode });
      this.messages = inj.rendered ? [task, { role: "system", content: inj.rendered }] : [task];
    } else {
      this.messages = [task];
    }
    return this.runLoop();
  }

  /**
   * continue = APPEND a turn: pushes the user message onto the EXISTING
   * conversation and runs one more loop (no reset). Multi-turn continuity
   * keeps tool_call/tool pairing and tape consistency (cur-031 blocker).
   */
  async continue(userMessage: string): Promise<{ state: LoopState; summary?: string; error?: string }> {
    this.messages.push({ role: "user", content: userMessage });
    return this.runLoop();
  }

  /**
  /** Refresh the abort signal for the NEXT turn (cur-036: one-shot
   * AbortController pollutes the loop — aborted once, aborted forever).
   * TUI creates a fresh controller per turn and sets it before continue.
   */
  setSignal(signal: AbortSignal): void {
    this.opts.signal = signal;
  }

  /** Tokens consumed across all turns (for UI status, cur-045). */
  getTokensUsed(): { total: number; input: number; output: number } {
    return { total: this.tokensUsed, input: this.inputTokens, output: this.outputTokens };
  }

  /** Restore cumulative usage after resuming a session from tape (Leo:
   *  restart showed 0 — counters are per-loop and reset on resume). */
  restoreTokens(usage: { total: number; input: number; output: number }): void {
    this.tokensUsed = usage.total;
    this.inputTokens = usage.input;
    this.outputTokens = usage.output;
  }

  /**
   * seed = restore/inject: sets initial messages (resume from tape, tests).
   * Validates tool pairing with OpenAI's parallel-tool semantics (cur-109): a
   * tool message is answered by the nearest preceding assistant that declares
   * its call id, and consecutive tool messages may share one declaration —
   * the live loop pushes `assistant(N calls) → tool×N`, so requiring the
   * *immediately* preceding message to be that assistant would reject the
   * loop's own shape.
   */
  seedConversation(history: ChatMessage[]): void {
    let owner: ChatMessage | null = null;
    const answered = new Set<string>();
    for (const m of history) {
      if (m.role === "assistant") {
        owner = m.toolCalls?.length ? m : null;
        answered.clear();
        continue;
      }
      if (m.role !== "tool") {
        owner = null; // any other message closes the declaration window
        continue;
      }
      if (!owner) throw new Error("seedConversation: orphan tool message (no matching assistant toolCalls)");
      if (m.toolCallId) {
        if (!owner.toolCalls?.some((c) => c.id === m.toolCallId)) {
          throw new Error("seedConversation: orphan tool message (no matching assistant toolCalls)");
        }
        if (answered.has(m.toolCallId)) {
          throw new Error(`seedConversation: duplicate tool result for toolCallId ${m.toolCallId}`);
        }
        answered.add(m.toolCallId);
      }
    }
    this.messages = [...history];
    this.state = "IDLE";
  }

  /** The shared inner loop (run/continue both enter here). */
  private async runLoop(): Promise<{ state: LoopState; summary?: string; error?: string }> {
    const maxIter = this.opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    const maxTokens = this.opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    // Per-run budget deltas (cur-056): tokensUsed/iterations are CUMULATIVE
    // across turns and are RESTORED from the tape on resume (restoreTokens).
    // A resumed session whose cumulative total already exceeds maxTokens
    // (the stuck session: input 998K > 1M budget) would otherwise fail the
    // guard before the first provider call — the turn returns ERROR with no
    // reply and the TUI looks stuck. Guard on THIS run's consumption instead.
    const runStartIterations = this.iterations;
    const runStartTokens = this.tokensUsed;

    while ((this.iterations - runStartIterations) < maxIter && (this.tokensUsed - runStartTokens) < maxTokens) {
      // Drain steering messages first
      if (this.steers.length > 0) {
        const steer = this.steers.shift()!;
        this.messages.push({ role: "system", content: `[steer] ${steer}` });
      }

      this.state = "THINKING";
      let gotDone = false;
      let summary: string | undefined;

      // Context management (v2.1 §2.4): M1.5 uses six-section compaction
      // (falls back to truncation when there's too little to summarize)
      const { messages: kept, report } = this.contextManager.compact(this.messages);
      if (report.truncated) {
        this.messages = kept;
        // observability: system note to the model + trace event (v2.1 §2.4)
        this.messages.push({ role: "system", content: report.note ?? "" });
        this.opts.hooks?.onEvent?.({
          seq: this.iterations,
          type: "context_truncated",
          droppedMessages: report.droppedMessages,
          droppedTokens: report.droppedTokens,
          mode: report.mode ?? "truncate",
          ts: new Date().toISOString(),
        });
        this.contextManager.resetOverflow();
      }

      // Expose registered tools to the provider so the model can call them
      const chatTools: ChatTool[] = this.tools.list().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));

      // Provider call with overflow recovery (v2.1 §2.4, Cursor F4):
      // context overflow -> compact -> retry; >3 overflows -> terminate
      let turnDone = false;
      let pendingAssistant: ChatMessage | null = null;
      while (!turnDone) {
        try {
          for await (const ev of this.opts.provider.chat(this.messages, { signal: this.opts.signal, tools: chatTools })) {
            if (ev.kind === "message" && ev.message) {
              const hasToolCalls = ev.message.toolCalls && ev.message.toolCalls.length > 0;
              if (hasToolCalls) {
                // turn-end declaration: full assistant message with toolCalls.
                // Its content was ALREADY streamed as deltas above, so do NOT
                // re-emit it via onAssistantMessage — the TUI appends every
                // hook payload to its buffer and would double the text (cur-xxx:
                // duplicate turns in the session tape).
                pendingAssistant = ev.message;
              } else if (ev.message.content) {
                // streaming fragment: show via hook, accumulate into ONE
                // conversation message (dedup — turn-end carries full text)
                this.opts.hooks?.onAssistantMessage?.(ev.message);
                if (!pendingAssistant) pendingAssistant = { ...ev.message };
                else {
                  const acc: ChatMessage = pendingAssistant;
                  pendingAssistant = { ...acc, content: acc.content + ev.message.content };
                }
              }
            } else if (ev.kind === "tool_call" && ev.toolName) {
              this.state = "TOOL_CALL";
              // flush the assistant message that declared this tool call
              if (pendingAssistant) {
                this.messages.push(pendingAssistant);
                pendingAssistant = null;
              }
              // observability: tell the UI what command/args ran (cur-044+:
              // TUI shows the tool call; omp/hermes style shows the command)
              this.opts.hooks?.onEvent?.({
                seq: this.iterations,
                type: "tool_call",
                tool: { name: ev.toolName, args: ev.args, permission: "allow" },
                callId: ev.callId,
                ts: new Date().toISOString(),
              });
              const result = await this.runTool(ev.toolName, ev.args ?? {}, ev.callId);
              this.state = "OBSERVING";
              // tool result back to the model as a tool message (OpenAI requires
              // tool_call_id referencing the original tool_calls)
              this.messages.push({
                role: "tool",
                name: ev.toolName,
                toolCallId: ev.callId,
                content: result.ok
                  ? (result.output ?? "")
                  : `ERROR: ${result.error ?? ""}${result.output ? `\n${result.output}` : ""}`,
              });
              // done tool hard gate (v2.1 §2.2): a SUCCESSFUL done tool call
              // transitions to DONE — regardless of Provider event kind.
              if (ev.toolName === "done" && result.ok) {
                gotDone = true;
                summary = String(ev.args?.summary ?? "");
                break;
              }
            } else if (ev.kind === "done") {
              gotDone = true;
              summary = ev.summary;
              if (pendingAssistant) {
                this.messages.push(pendingAssistant);
                pendingAssistant = null;
              }
              break;
            }
            if (ev.usage?.tokens) {
              this.tokensUsed += ev.usage.tokens;
              this.inputTokens += ev.usage.input ?? 0;
              this.outputTokens += ev.usage.output ?? 0;
            }
          }
          // flush any remaining assistant text (no tools, no done — gate note next)
          if (pendingAssistant) {
            this.messages.push(pendingAssistant);
            pendingAssistant = null;
          }
          turnDone = true;
        } catch (e) {
          // Abort (Ctrl+C in TUI): cancel the turn, propagate as CANCELLED
          if (e instanceof Error && e.name === "AbortError") {
            this.state = "CANCELLED";
            this.opts.hooks?.onSessionEnd?.(this.state);
            return { state: this.state };
          }
          // Classify: only context overflow triggers compact+retry
          const msg = e instanceof Error ? e.message : String(e);
          const classified = classifyError(undefined, msg);
          if (classified.category === "overflow") {
            const { shouldTerminate } = this.contextManager.overflowRecovery();
            if (shouldTerminate) {
              this.state = "ERROR";
              this.opts.hooks?.onSessionEnd?.(this.state);
              return { state: this.state, error: msg };
            }
            // flush streamed assistant text so compaction has content (F1×F3)
            if (pendingAssistant) {
              this.messages.push(pendingAssistant);
              pendingAssistant = null;
            }
            // compact then retry the same turn; if compaction didn't actually
            // reduce anything, terminate instead of looping on API burn (F3)
            const { messages: compacted, report } = this.contextManager.compact(this.messages);
            if (!report.truncated) {
              this.state = "ERROR";
              this.opts.hooks?.onSessionEnd?.(this.state);
              return { state: this.state, error: msg };
            }
            this.messages = compacted;
            this.messages.push({ role: "system", content: report.note ?? "" });
            continue;
          }
          // Other errors: report and stop (M2 scope; retry/backoff is M4)
          this.state = "ERROR";
          this.opts.hooks?.onEvent?.({
            seq: this.iterations,
            type: "error",
            category: classified.category,
            retryable: classified.retryable,
            message: msg,
            faultSide: "env",
            ts: new Date().toISOString(),
          });
          return { state: this.state, error: msg };
        }
      }

      this.iterations++;

      // done tool hard gate: only done() transitions to DONE
      if (gotDone) {
        this.state = "DONE";
        if (this.opts.memory?.enabled) {
          // P1-2 (cur-104 Q1): DONE-only consolidation — recurring facts
          // become self-report entries; ERROR/CANCELLED never write MEMORY.md.
          try {
            consolidateSessionMemory(
              this.opts.cwd,
              summary,
              this.messages,
              new RecurrenceGate(2, this.opts.memory.recurrenceStatsPath)
            );
          } catch {
            // memory is best-effort — never fail the session over it
          }
        }
        this.opts.hooks?.onSessionEnd?.(this.state, summary);
        return { state: this.state, summary };
      }

      // Pure final text without done: inject the gate message and continue
      if (!gotDone && !this.hasPendingToolCalls()) {
        const followUp = this.followUps.shift();
        if (followUp) {
          this.messages.push({ role: "system", content: `[follow-up] ${followUp}` });
        } else {
          this.messages.push({
            role: "system",
            content:
              "You appear to be done, but you must call the `done` tool with a summary to finish. Continue working or call done.",
          });
        }
      }
    }

    // Reached only when the per-run budget is exhausted (gotDone returns from
    // inside the loop). Surface a concrete message — the old bare ERROR left
    // the TUI showing nothing ("no reply"), cur-056 nit.
    const runIterations = this.iterations - runStartIterations;
    const runTokens = this.tokensUsed - runStartTokens;
    this.state = "ERROR";
    this.opts.hooks?.onSessionEnd?.(this.state);
    return {
      state: this.state,
      error:
        runTokens >= maxTokens
          ? `per-run token budget exceeded (${runTokens}/${maxTokens})`
          : `per-run iteration budget exceeded (${runIterations}/${maxIter})`,
    };
  }

  private hasPendingToolCalls(): boolean {
    const last = this.messages[this.messages.length - 1];
    return last?.role === "tool";
  }

  private async runTool(
    name: string,
    args: Record<string, unknown>,
    callId?: string
  ): Promise<{ ok: boolean; output?: string; error?: string }> {
    const ctx: ToolContext = {
      cwd: this.opts.cwd,
      permission: "ask",
      signal: this.opts.signal,
      // T3 async tool execution: pipe live stdout chunks to the UI channel.
      // Ephemeral — the tape only records the final tool_result.
      onOutput: (chunk) => {
        this.opts.hooks?.onToolOutput?.({ toolName: name, callId, chunk });
      },
    };
    // Read-only tools default allow; ask stays ask for the hook to decide
    const tool = this.tools.get(name);
    if (tool) ctx.permission = tool.defaultPermission;

    // Plan mode (opencode build/plan): write tools forbidden, bash requires
    // explicit approval — never auto-approved (v2.1 §2.3)
    const WRITE_TOOLS: Record<string, true> = { write: true, bash: true };
    const isWrite = WRITE_TOOLS[name] || (name === "git" && !isReadOnlyGit(args));
    if (this.opts.mode === "plan" && isWrite) {
      return this.emitToolResult(name, { ok: false, error: `blocked by plan mode (read-only analysis): ${name}` }, callId);
    }

    // M-next Guardian static rules (v2.1 §8.2, cur-093/094): classify BEFORE
    // autoApproveAsk. Three branches:
    //   deny  → always blocked (ignores autoApproveAsk)
    //   ask   → always WAITING_USER (ignores autoApproveAsk) unless an
    //           interactive hook is unavailable → deny (safe, no TTY wait)
    //   allow / unmatched → existing autoApproveAsk path
    const guard = classify(name, args, { cwd: this.opts.cwd, mode: this.opts.mode ?? "build" });
    if (guard.permission === "deny") {
      return this.emitToolResult(name, { ok: false, error: `${guard.reason} (guardian[${guard.category}])` }, callId);
    }
    if (guard.permission === "ask") {
      if (this.opts.hooks?.onPermissionRequest) {
        // WAITING_USER: suspend execution, ask the user (allow/deny/timeout)
        this.state = "WAITING_USER";
        const timeoutMs = this.opts.permissionTimeoutMs ?? 5 * 60 * 1000;
        let allowed: boolean;
        let timedOut = false;
        try {
          const decision = this.opts.hooks.onPermissionRequest(name, args, guard.reason);
          const result = await Promise.race([
            decision,
            new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs)),
          ]);
          if (result === "timeout") {
            timedOut = true;
            allowed = false;
          } else {
            allowed = result;
          }
        } catch {
          allowed = false;
        }
        this.state = "TOOL_CALL";
        if (!allowed) {
          const error = timedOut
            ? `${guard.reason} — approval timed out (${timeoutMs}ms)`
            : `${guard.reason} — denied by user`;
          return this.emitToolResult(name, { ok: false, error }, callId);
        }
        // user allowed: fall through to execution
        ctx.permission = "allow";
      } else {
        // no interactive channel (--print): deny — keep read-only safe
        return this.emitToolResult(name, { ok: false, error: `${guard.reason} — no approval channel` }, callId);
      }
    }

    // M1 --print dev mode: auto-approve ask-level tools (v2.1 §2.3).
    // M-next: only reached for Guardian allow/unmatched calls (cur-094).
    if (this.opts.autoApproveAsk && ctx.permission === "ask" && this.opts.mode !== "plan") {
      ctx.permission = "allow";
    }

    // Permission hook
    if (this.opts.hooks?.beforeToolCall) {
      const ok = await this.opts.hooks.beforeToolCall(name, args, ctx);
      if (!ok) return this.emitToolResult(name, { ok: false, error: `blocked by beforeToolCall: ${name}` }, callId);
    }

    const result = await this.tools.execute(name, args, ctx);

    // afterToolCall hook: scrub/rewrite the result before it reaches the
    // model (v2.1 F4 redaction; audit of sensitive output)
    let finalResult = result;
    if (this.opts.hooks?.afterToolCall) {
      const scrubbed = this.opts.hooks.afterToolCall(name, result);
      if (scrubbed) finalResult = { ...result, ...scrubbed };
    }
    return this.emitToolResult(name, finalResult, callId);
  }

  /** Emit a tool_result trace event and return the result (single choke point) */
  private emitToolResult(name: string, result: ToolResult, callId?: string): ToolResult {
    this.opts.hooks?.onEvent?.({
      seq: this.iterations,
      type: "tool_result",
      toolName: name,
      callId,
      ok: result.ok,
      output: result.output,
      error: result.error,
      truncated: result.truncated,
      redacted: result.redacted,
      ts: new Date().toISOString(),
    });
    return result;
  }

  /** Current conversation (for resume / trace) */
  getConversation(): ChatMessage[] {
    return this.messages;
  }
}

/** Plan-mode helper: git is read-only when its subcommand is status/diff/log/show (F5). */
function isReadOnlyGit(args: Record<string, unknown>): boolean {
  const sub = String(args.args ?? "").trim();
  return /^(status|diff|log|show)\b/.test(sub) && !/[;&|`$()<>]/.test(sub);
}
