/**
 * Internal machinery for GREEDY folding solvers (flat-profile, oldest-first).
 *
 * These solvers decide one group-raise at a time; that iteration is their
 * algorithm, so it lives here as a private implementation detail behind the
 * solver protocol — the picker never sees intermediate steps. Monotonic by
 * construction: greedy steps only raise (kv-stable is the only solver that
 * plans bidirectionally, and it solves in closed form). There are three
 * exceptions. The seed: a pinned chunk starts at 0, whatever it carried, and
 * a chunk carried at a level where it has no summary starts at the next level
 * down where it has one. Groups the solve leaves folded in part, which are
 * lowered where the plan stays within the soft target, for this request only
 * (`unfoldPartialGroups`). And, where the caller asks for it, a solve whose
 * plans it would all refuse, which undoes the folds that cost more than what
 * they replace (`withoutCostlyFolds`).
 *
 * A chunk's summary at a level is the one `SummaryTree.ancestorAt` gives, so
 * it lists the chunk. Raising a summary moves the leaves whose summary at its
 * level it is, the chunk that chose it among them; a leaf the summary lists
 * whose own lineage has another summary there, or none, keeps its level. A
 * step raises a chunk through its next summary up
 * (`GreedyState.nextAncestor`), past a level where it has none.
 *
 * Extracted from the former picker-side `MutableFoldingState` when the op
 * walk was retired (see folding-strategy.ts header).
 */

import type {
  ChunkId,
  SummaryId,
  FoldingBudget,
  FoldingSolution,
  ProduceRequest,
} from './folding-strategy.js';
import type { PickerInputs, PickerChunk } from './picker.js';
import { projectToValidCut } from './kv-control.js';
import { SummaryTree, type SummaryNode } from './summary-tree.js';

/** Read-only chunk view for greedy step decisions. */
export interface GreedyChunkView {
  id: ChunkId;
  sequence: number;
  rawTokens: number;
  currentResolution: number;
  /** The chunk's summary at `level`, which lists it
   *  (`SummaryTree.ancestorAt`), or null when it has none there. */
  ancestorAt(level: number): SummaryNode | null;
}

/** One greedy decision. */
export type GreedyOp =
  | { kind: 'raise'; groupRoot: SummaryId; passedOver: boolean }
  | { kind: 'produce'; request: ProduceRequest };

export interface GreedyState {
  /** Foldable middle (not head/tail, not pinned, not locked), source order. */
  foldableMiddle(): readonly GreedyChunkView[];
  /** Rendered-token estimate at the current resolutions. */
  tokenCount(): number;
  /** The chunk's summary at the lowest level above its current one where it
   *  has one, or null when no summary above lists it. A level its lineage
   *  skips, or one whose summary doesn't list it, is passed over, since the
   *  strategy can't produce a summary there: below that level the lineage
   *  already links upward, and its production (`handleProducedOps`) makes an
   *  L1 only for a chunk without one, and merges only summaries that link to
   *  none, two or more at a time. A step that passes over passes a chunk
   *  with null by; a step asks for the next level only when every chunk it
   *  tries has null, which that production makes only on those terms. A
   *  method of the state rather than of each view, since the engine makes
   *  every view again after each raise. */
  nextAncestor(chunk: GreedyChunkView): SummaryNode | null;
}

/** One greedy step: a raise, a produce, or null when the plan is done. */
export type GreedyStep = (state: GreedyState, budget: FoldingBudget) => GreedyOp | null;

/**
 * Drive greedy steps to a full solution.
 *
 * Levels are carried one chunk at a time, so a summary can be carried for some
 * of its chunks and not for others, as after an unpin: the others are sent raw
 * beside a recall that holds them, and count twice. Where the solve ends
 * within the soft target, and is still within it with such groups lowered
 * (`unfoldPartialGroups`), the lowered plan is the solution if the caller
 * takes it (`FoldingBudget.acceptsLowered`). The levels the solve ended at are
 * then the ones to save (`FoldingSolution.levelsToSave`): from the lowered
 * ones a later solve could fold what these send raw, and be refused where
 * these fit.
 *
 * A step is called with the current state and must return a raise, a
 * produce (recorded; solving stops — the caller enqueues production and the
 * next compile retries), or null (done). The internal bound is a safety net
 * against a non-monotonic step; a well-behaved greedy step raises each chunk
 * at most maxLevel times.
 *
 * Each step function in `steps` is a rule for a whole solve, tried in order.
 * The first is the solver's rule: its solve is the solution if its last plan
 * fits the hard budget (`totalBudget`). Each later one is a rule the solver
 * used before: it is the solution if the caller accepts it (within
 * `rejectionBudget`). A raise can grow the plan: it moves only the group's
 * unprotected middle leaves, and the summary's recall takes their place, so
 * where the rest of the group is pinned, locked or in the head or tail
 * window, the summary can cost more than what it replaces. So otherwise the
 * solution is the plan with the fewest tokens that any solve passed through,
 * the starting plan included, with the produce that solve asked for, the
 * first solve's winning a tie. Where that is over the caller's line too, but
 * one of the plans fits without its costly folds, the solution says so
 * (`fitsWithoutCostlyFolds`), and with `undoCostlyFolds` set it is that plan
 * (`withoutCostlyFolds`).
 */
export function runGreedy(inputs: PickerInputs, budget: FoldingBudget, steps: readonly GreedyStep[]): FoldingSolution {
  const accepted = budget.rejectionBudget ?? budget.totalBudget;
  // The caller's line is floored, so a fractional budget can be above it: the
  // last solve must not stop between the two, where it would be refused.
  if (budget.undoCostlyFolds && accepted < budget.totalBudget) {
    budget = { ...budget, totalBudget: accepted, targetBudget: Math.min(budget.targetBudget, accepted) };
  }
  // At or below this, a step asks for nothing and the caller accepts the plan.
  const target = Math.min(budget.targetBudget, accepted);
  const solves: Solve[] = [];
  for (const step of steps) {
    const solve = solveWith(inputs, budget, step);
    const line = solve.passedOver ? budget.totalBudget : accepted;
    if (solve.engine.tokenCount() <= line) {
      const solution = solutionOf(solve.engine, solve.produced, budget);
      if (solve.engine.tokenCount() > target) return solution;
      if (!solve.engine.unfoldPartialGroups() || solve.engine.tokenCount() > target) return solution;
      const lowered = solutionOf(solve.engine, [], budget);
      if (budget.acceptsLowered?.(lowered.frontier) === false) return solution;
      return { ...lowered, levelsToSave: solution.frontier };
    }
    solves.push(solve);
    if (!solve.passedOver) break;
  }
  let best = solves[0]!;
  for (const solve of solves) if (solve.fewest.tokens < best.fewest.tokens) best = solve;
  const engine = best.fewest.raises === best.raises.length ? best.engine : replay(inputs, best, best.fewest.raises);
  const solution = solutionOf(engine, best.produced, budget);
  if (best.fewest.tokens <= accepted) return solution;
  // The first rule passes over, so its last plan has every chunk as high as
  // it goes, and no plan is smaller than that one without its costly folds.
  const smallest = solves[0]!.engine.cheapestLevels().tokens;
  if (smallest > accepted) return solution;
  if (budget.undoCostlyFolds) return withoutCostlyFolds(inputs, budget, solves[0]!, smallest);
  return { ...solution, fitsWithoutCostlyFolds: true };
}

/** The plan a solve had after its first `raises` raises. */
function replay(inputs: PickerInputs, solve: Solve, raises: number): GreedyEngine {
  const engine = new GreedyEngine(inputs, solve.engine.tree);
  for (const groupRoot of solve.raises.slice(0, raises)) engine.applyRaise(groupRoot);
  return engine;
}

/**
 * One of the solve's plans, without the folds that cost more than what they
 * replace (`GreedyEngine.cheapestLevels`). `smallest` is the size its last
 * plan has that way, the smallest there is.
 *
 * A summary whose chunks were mostly pinned after it was folded stands for
 * the few left and can cost more than they do raw, and no raise lowers it.
 *
 * So as not to fold everything as deep as that last plan does, a binary
 * search looks for an earlier one that gets within the soft target this way,
 * or, where the last doesn't, for one that gets as small as it. A raise adds
 * folds to choose from, so the plans mostly shrink along the solve. Where a
 * group was carried half folded, one can grow on the way, and the search can
 * then settle on a later plan than the first that would do.
 */
function withoutCostlyFolds(inputs: PickerInputs, budget: FoldingBudget, solve: Solve, smallest: number): FoldingSolution {
  const line = Math.max(smallest, budget.targetBudget);
  let low = 0;
  let high = solve.raises.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (replay(inputs, solve, middle).cheapestLevels().tokens <= line) high = middle;
    else low = middle + 1;
  }
  const engine = replay(inputs, solve, high);
  engine.lowerTo(engine.cheapestLevels().levels);
  // Within the soft target a step asks for nothing.
  return solutionOf(engine, engine.tokenCount() > budget.targetBudget ? solve.produced : [], budget);
}

/** A whole solve under one step rule: its last plan, the produce it asked
 *  for, the raises it applied, and the fewest-token plan it passed through,
 *  as the number of those raises that made it. */
interface Solve {
  engine: GreedyEngine;
  produced: ProduceRequest[];
  raises: SummaryId[];
  fewest: { raises: number; tokens: number };
  passedOver: boolean;
}

function solveWith(inputs: PickerInputs, budget: FoldingBudget, step: GreedyStep): Solve {
  const engine = new GreedyEngine(inputs);
  const produced: ProduceRequest[] = [];
  const raises: SummaryId[] = [];
  const bound = Math.max(1000, inputs.chunks.length * 10);
  let fewest: Solve['fewest'] = { raises: 0, tokens: engine.tokenCount() };
  let passedOver = false;
  let iterations = 0;

  for (;;) {
    if (iterations++ >= bound) {
      throw new Error(
        `greedy fold solver exceeded internal bound (${bound} for ${inputs.chunks.length} chunks); non-monotonic step`,
      );
    }
    const op = step(engine, budget);
    if (!op) break;
    if (op.kind === 'produce') {
      produced.push(op.request);
      break; // record and stop; caller enqueues, next compile retries
    }
    engine.applyRaise(op.groupRoot);
    raises.push(op.groupRoot);
    if (op.passedOver) passedOver = true;
    const tokens = engine.tokenCount();
    if (tokens < fewest.tokens) fewest = { raises: raises.length, tokens };
  }
  return { engine, produced, raises, fewest, passedOver };
}

function solutionOf(engine: GreedyEngine, produced: ProduceRequest[], budget: FoldingBudget): FoldingSolution {
  return {
    frontier: engine.snapshotResolutions(),
    produced,
    // Greedy exhaustion: no production requested after search, still above
    // the soft target. May replay cheaper raw even with summaries available
    // — see FoldingSolution.exhausted.
    exhausted: produced.length === 0 && engine.tokenCount() > budget.targetBudget,
  };
}

class GreedyEngine implements GreedyState {
  private readonly chunkOrder: PickerChunk[];
  private readonly chunkById = new Map<ChunkId, PickerChunk>();
  private readonly headChunkIds: ReadonlySet<ChunkId>;
  private readonly tailChunkIds: ReadonlySet<ChunkId>;
  private readonly headTokens: number;
  private readonly tailTokens: number;
  private readonly resolutions = new Map<ChunkId, number>();
  private foldableCache: GreedyChunkView[] | null = null;
  private tokenCacheValid = false;
  private tokenCacheValue = 0;

  /** `tree` is one built from the same inputs, when there is one already. */
  constructor(inputs: PickerInputs, readonly tree = new SummaryTree(inputs)) {
    this.chunkOrder = [...inputs.chunks].sort((a, b) => a.sequence - b.sequence);
    for (const c of this.chunkOrder) {
      this.chunkById.set(c.id, c);
      // A pinned chunk renders raw, as computeTokens and the picker's
      // accounting already price it, whether or not the agent locked it. Its
      // carried resolution can be a fold from before the pin was added, and
      // the frontier is what renders (and what the strategy stores), so it
      // starts at 0. A level carried from before the summary tree's links
      // changed can be one where the chunk has no summary, which a greedy
      // step, only raising, would never leave: it starts at the next level
      // down where it has one.
      this.resolutions.set(c.id, c.pinned ? 0 : this.tree.renderableLevel(c.id, c.currentResolution));
    }
    this.headChunkIds = inputs.headChunkIds;
    this.tailChunkIds = inputs.tailChunkIds;
    this.headTokens = inputs.headTokens;
    this.tailTokens = inputs.tailTokens;
  }

  foldableMiddle(): readonly GreedyChunkView[] {
    if (this.foldableCache) return this.foldableCache;
    const out: GreedyChunkView[] = [];
    for (const c of this.chunkOrder) {
      if (this.headChunkIds.has(c.id) || this.tailChunkIds.has(c.id)) continue;
      if (c.pinned || c.lockedByAgent) continue;
      out.push(this.makeView(c));
    }
    this.foldableCache = out;
    return out;
  }

  nextAncestor(chunk: GreedyChunkView): SummaryNode | null {
    const from = (this.resolutions.get(chunk.id) ?? 0) + 1;
    const next = this.tree.ancestorAt(chunk.id, from);
    if (next) return next;
    const top = this.tree.maxLevel(chunk.id);
    for (let k = from + 1; k <= top; k++) {
      const node = this.tree.ancestorAt(chunk.id, k);
      if (node) return node;
    }
    return null;
  }

  tokenCount(): number {
    if (this.tokenCacheValid) return this.tokenCacheValue;
    this.tokenCacheValue = this.computeTokens();
    this.tokenCacheValid = true;
    return this.tokenCacheValue;
  }

  snapshotResolutions(): ReadonlyMap<ChunkId, number> {
    return new Map(this.resolutions);
  }

  /** Raise every unprotected leaf whose summary at groupRoot's level is
   *  groupRoot to that level. */
  applyRaise(groupRoot: SummaryId): void {
    const summary = this.tree.summary(groupRoot);
    if (!summary) throw new Error(`greedy fold: applyRaise: unknown groupRoot ${groupRoot}`);
    const targetLevel = summary.level;
    for (const id of summary.leafChunkIds) {
      const chunk = this.chunkById.get(id);
      if (!chunk) continue;
      if (chunk.pinned || chunk.lockedByAgent) continue;
      if (this.headChunkIds.has(id) || this.tailChunkIds.has(id)) continue;
      if (this.tree.ancestorAt(id, targetLevel)?.id !== groupRoot) continue;
      const current = this.resolutions.get(id) ?? 0;
      if (current < targetLevel) this.resolutions.set(id, targetLevel);
    }
    this.foldableCache = null;
    this.tokenCacheValid = false;
  }

  /**
   * Lower each group folded in part to levels its chunks share, as
   * kv-control does with its carried levels (`projectToValidCut`). The
   * chunks no raise moves keep their level and hold no group back. A summary
   * one of them renders is sent whatever the rest of its group does, so a
   * chunk that renders it too stays there: raw, it would be sent twice.
   * Returns whether it lowered any.
   */
  unfoldPartialGroups(): boolean {
    const foldable = this.foldableMiddle();
    const held = new Set(this.chunkById.keys());
    for (const c of foldable) held.delete(c.id);
    const staying = new Set<SummaryId>();
    for (const id of held) {
      if (this.headChunkIds.has(id) || this.tailChunkIds.has(id)) continue;
      const summary = this.tree.ancestorAt(id, this.resolutions.get(id) ?? 0);
      if (summary) staying.add(summary.id);
    }
    const carried = this.snapshotResolutions();
    projectToValidCut(this.resolutions, this.tree, this.chunkOrder, held, new Map(), held);
    if (staying.size > 0) {
      for (const c of foldable) {
        for (let level = carried.get(c.id)!; level > c.currentResolution; level--) {
          const summary = c.ancestorAt(level);
          if (summary && staying.has(summary.id)) this.resolutions.set(c.id, level);
        }
      }
    }
    this.foldableCache = null;
    this.tokenCacheValid = false;
    return foldable.some((c) => c.currentResolution < carried.get(c.id)!);
  }

  /**
   * The levels, none above the current ones, that render in the fewest
   * tokens, and that token count. From the lowest level up, each summary's
   * chunks fold into it together unless it costs more than what they render
   * as below it; at the same cost the fold stays. A summary is free where a
   * chunk that can't move, one the agent locked, renders it already, and
   * what a chunk outside the group still renders isn't saved. So where some
   * chunks of a group sit lower than the rest, a smaller plan can be missed;
   * at the end of a solve that passes over, none do.
   */
  cheapestLevels(): { levels: ReadonlyMap<ChunkId, number>; tokens: number } {
    const foldable = this.foldableMiddle();
    const levels = new Map<ChunkId, number>();
    /** How many chunks render each summary. */
    const rendering = new Map<SummaryId, number>();
    let tokens = this.headTokens + this.tailTokens;
    for (const c of foldable) {
      levels.set(c.id, 0);
      tokens += c.rawTokens;
    }
    for (const c of this.chunkOrder) {
      if (levels.has(c.id) || this.headChunkIds.has(c.id) || this.tailChunkIds.has(c.id)) continue;
      const summary = this.tree.ancestorAt(c.id, this.resolutions.get(c.id) ?? 0);
      if (!summary) {
        tokens += c.rawTokens;
        continue;
      }
      if (!rendering.has(summary.id)) tokens += summary.recallTokens;
      rendering.set(summary.id, (rendering.get(summary.id) ?? 0) + 1);
    }
    // The levels there are summaries at: a damaged store can skip many.
    const summaryLevels = [...new Set(this.tree.allSummaries().map((s) => s.level))].sort((a, b) => a - b);
    for (const level of summaryLevels) {
      const groups = new Map<SummaryNode, GreedyChunkView[]>();
      for (const c of foldable) {
        const summary = c.currentResolution >= level ? c.ancestorAt(level) : null;
        if (!summary) continue;
        const group = groups.get(summary);
        if (group) group.push(c);
        else groups.set(summary, [c]);
      }
      for (const [summary, group] of groups) {
        const below = new Map<SummaryId, number>();
        let saved = 0;
        for (const c of group) {
          const rendered = c.ancestorAt(levels.get(c.id)!);
          if (!rendered) {
            saved += c.rawTokens;
            continue;
          }
          const count = (below.get(rendered.id) ?? 0) + 1;
          below.set(rendered.id, count);
          if (count === rendering.get(rendered.id)) saved += rendered.recallTokens;
        }
        const already = rendering.get(summary.id) ?? 0;
        const cost = already > 0 ? 0 : summary.recallTokens;
        if (cost > saved) continue;
        tokens += cost - saved;
        for (const [id, count] of below) {
          const left = rendering.get(id)! - count;
          if (left > 0) rendering.set(id, left);
          else rendering.delete(id);
        }
        rendering.set(summary.id, already + group.length);
        for (const c of group) levels.set(c.id, level);
      }
    }
    return { levels, tokens };
  }

  /** Put the chunks in `levels` at theirs. */
  lowerTo(levels: ReadonlyMap<ChunkId, number>): void {
    for (const [id, level] of levels) this.resolutions.set(id, level);
    this.foldableCache = null;
    this.tokenCacheValid = false;
  }

  private makeView(c: PickerChunk): GreedyChunkView {
    const self = this;
    return {
      id: c.id,
      sequence: c.sequence,
      rawTokens: c.rawTokens,
      get currentResolution() {
        return self.resolutions.get(c.id) ?? 0;
      },
      ancestorAt(level: number): SummaryNode | null {
        return self.tree.ancestorAt(c.id, level);
      },
    };
  }

  /** Mirrors the picker's applied-frontier accounting (see picker.ts) for
   *  the frontiers this engine plans, where each chunk's level has a summary
   *  that lists it. */
  private computeTokens(): number {
    let total = this.headTokens + this.tailTokens;
    const renderedSummaries = new Set<SummaryId>();
    for (const c of this.chunkOrder) {
      if (this.headChunkIds.has(c.id) || this.tailChunkIds.has(c.id)) continue;
      const effectiveResolution = c.pinned ? 0 : this.resolutions.get(c.id) ?? 0;
      if (effectiveResolution === 0) {
        total += c.rawTokens;
        continue;
      }
      const ancestor = this.tree.ancestorAt(c.id, effectiveResolution);
      if (!ancestor) {
        total += c.rawTokens;
        continue;
      }
      if (renderedSummaries.has(ancestor.id)) continue;
      renderedSummaries.add(ancestor.id);
      total += ancestor.recallTokens;
    }
    return total;
  }
}
