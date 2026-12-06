/**
 * chita auto-compact reachability guard
 *
 * The auto-compact line is only worth anything if ONE run can grow the
 * conversation to it before the per-run spend fuse (`AgentLoop.maxTokens`,
 * default `config.budgetTokensFor(cfg)`) ends the run. Before this guard the
 * line came straight from the model window — a 1M-window model (DeepSeek)
 * put it at 1,015,576 while the same run fuse-stopped at 2,000,000, and since
 * every turn re-sends the whole conversation the run burned its fuse long
 * before the context ever got there. Compaction never fired; `fix-plan-
 * session-review-20260925.md` problem 1 came back for large windows.
 *
 * Production callers (CLI/TUI) keep computing the line from the window in
 * `config.autoCompactAt()`; both that function and `AgentLoop` apply this cap,
 * so a library caller cannot wire a line the fuse always beats.
 */

/**
 * Assumed context growth per turn (tokens) when bounding the line.
 *
 * A chita turn adds a couple of tool results (each capped at 4,096 chars ≈ 1.2K
 * tokens) plus assistant text, so a heavy coding turn lands around 20K tokens;
 * the review's own arithmetic for this defect used 20K/40K/80K per turn, and
 * 20K is the slowest of those — the case where a line has to be lowest to still
 * fire. 20K is also what it takes for a *fresh* run to make the fuse the
 * binding limit: 16 turns × ~20K context each ≈ 2M.
 */
export const AUTOCOMPACT_GROWTH_PER_TURN = 20_000;

/**
 * Longest auto-compact line a single run can reach with budget left to keep
 * working after it compacts.
 *
 * Every turn re-sends the whole conversation, so with steady growth `g` the
 * N-th turn bills about `(N-1)·g` and the cumulative spend after N turns is
 * about `g·N²/2`, while the context is `g·N`. A line at `L` is crossed after
 * ~`L/g` turns, having spent ~`L²/(2g)`. Requiring that crossing to leave at
 * least half the fuse in hand:
 *
 *     L² / (2g) ≤ B/2   →   L ≤ sqrt(B·g)
 *
 * Defaults (B = 2,000,000, g = 20,000) → 200,000, about 19% of a 1M window.
 * Measured on the simulated run in config.test.ts (four ~5K tool results per
 * turn): the first compaction bills 1.10M of the 2M fuse at g = 20K, 0.70M at
 * g = 40K, 0.30M at g = 60K and 0.25M at g = 100K — it fires with budget to
 * spare in every growth rate the review considered, and the run reaches DONE
 * instead of dying on the fuse.
 *
 * The hard bound `sqrt(2·B·g)` is where the fuse fires in the same turn
 * compaction would — the run compacts and immediately dies, which is not
 * "compaction before the fuse". Both bounds sit far below the 1,015,576 the
 * window formula gives for DeepSeek, so this cap is what actually decides
 * large windows; 200K and smaller windows stay above it and keep the Claude
 * Code line untouched.
 *
 * A non-positive or non-finite budget means the fuse is misconfigured (the run
 * is killed on the first turn anyway) — return no cap rather than a 1-token
 * line, which would compact on every single turn.
 */
export function reachableCompactCap(
  budgetTokens: number,
  growthPerTurn: number = AUTOCOMPACT_GROWTH_PER_TURN,
): number {
  const budget = Number(budgetTokens);
  const growth = Number(growthPerTurn);
  if (!Number.isFinite(budget) || budget <= 0) return Number.POSITIVE_INFINITY;
  if (!Number.isFinite(growth) || growth <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(Math.sqrt(budget * growth));
}
