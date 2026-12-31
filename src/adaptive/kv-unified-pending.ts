import type { PickerInputs } from './picker.js';
import type { CanonicalSummaryForest } from './kv-unified.js';

export interface PendingEmission {
  readonly kind: 'raw' | 'recall';
  readonly key: string;
  readonly tokens: number;
  readonly sequence: number;
}

/** A buffered emission with its receipt position, Infinity for no unit of it. */
interface HeldEmission extends PendingEmission {
  readonly position: number;
}

/** What a label whose cache prefix is intact still holds back on a buffered
 * forest: the emissions waiting for a chronologically earlier branch, and
 * `limit`, the last receipt marker (a unit count) the prefix can reach given
 * everything the label has emitted. */
export interface PendingWindow {
  readonly limit: number;
  readonly emissions: readonly HeldEmission[];
}

export const NO_PENDING: PendingWindow = Object.freeze({ limit: Infinity, emissions: Object.freeze([]) as readonly HeldEmission[] });

/** The state-key part of a window. Labels of one state that agree on it (and
 * on the units already matched) reach the same marker whatever is emitted
 * next, so they price the cache alike. */
export function pendingKey({ limit, emissions }: PendingWindow): string {
  if (emissions.length === 0) return `${limit}`;
  return `${limit}/${emissions.map((emission) => `${emission.sequence}/${emission.kind}/${emission.key}`).join(',')}`;
}

/** Decides, when an emission is buffered, what it can still change.
 *
 * The cache term reads one thing from a cut: the last marker inside the
 * longest common prefix of its units, in chronological order, and the
 * receipt's. Say an emission `e` is buffered, and `b` is the first receipt
 * unit that can't come before `e`: its earliest possible first leaf is `e`'s
 * or later, and `e` has taken its own first leaf. Unless `e` is that unit or
 * an earlier one, the prefix ends at `b` or before, so no marker past `b` is
 * reached. The label's `limit` keeps the lowest such marker.
 *
 * Below the limit the prefix depends on which receipt units are emitted and
 * in what order. Any other emission can only end it, by coming before one of
 * those units that isn't matched yet; most come after every one of them,
 * wherever they are emitted, and are dropped. Of the rest the earliest ends
 * the prefix wherever a later one would, so it alone is kept. */
export class PendingReceipt {
  readonly start: PendingWindow;
  /** Receipt position by `kind/key`. */
  private readonly positions = new Map<string, number>();
  /** The last marker at or below each unit count. */
  private readonly markerAt: Int32Array;
  /** The running maximum, over the receipt units, of the first sequence a unit
   * can be emitted at in this forest. */
  private readonly earliest: Float64Array;
  /** The last sequence each unit can be emitted at. */
  private readonly last: Float64Array;
  /** By limit, the running maximum of `last` from each unit up to the limit. */
  private readonly latest = new Map<number, Float64Array>();

  constructor(units: readonly { kind: string; key: string }[], markers: ReadonlyMap<number, number>,
    forest: CanonicalSummaryForest, inputs: PickerInputs) {
    const n = units.length;
    this.markerAt = new Int32Array(n + 1);
    this.earliest = new Float64Array(n);
    this.last = new Float64Array(n);
    let reachable = n;
    let earliest = -Infinity;
    for (let i = 0; i < n; i++) {
      this.markerAt[i + 1] = markers.has(i + 1) ? i + 1 : this.markerAt[i];
      const unit = units[i], id = `${unit.kind}/${unit.key}`;
      const range = this.positions.has(id) ? null : emissionRange(unit, forest, inputs);
      if (range === null) reachable = Math.min(reachable, i);
      else this.positions.set(id, i);
      const [first, last] = range ?? [Infinity, Infinity];
      this.earliest[i] = earliest = Math.max(earliest, first);
      this.last[i] = last;
    }
    this.start = { limit: this.markerAt[reachable], emissions: NO_PENDING.emissions };
  }

  /** `window` with `emission` buffered, for a label that matched `matched` units. */
  admit(window: PendingWindow, emission: PendingEmission, matched: number): PendingWindow {
    const position = this.positions.get(`${emission.kind}/${emission.key}`) ?? Infinity;
    // The first unit whose earliest sequence is the emission's or later.
    let blocked = 0;
    for (let high = this.earliest.length; blocked < high;) {
      const middle = (blocked + high) >>> 1;
      if (this.earliest[middle] < emission.sequence) blocked = middle + 1; else high = middle;
    }
    const limit = blocked < position ? Math.min(window.limit, this.markerAt[blocked]) : window.limit;
    return this.held(limit, [...window.emissions, { ...emission, position }], matched);
  }

  /** The window that holds what `emissions` can still change. */
  held(limit: number, emissions: readonly HeldEmission[], matched: number): PendingWindow {
    const latest = this.latestUnder(limit)[matched] ?? -Infinity;
    let intruder: HeldEmission | undefined;
    const kept = emissions.filter((emission) => {
      if (emission.position < limit) return true;
      if (emission.sequence <= latest && !(intruder && intruder.sequence < emission.sequence)) intruder = emission;
      return false;
    });
    if (intruder) kept.push(intruder);
    return { limit, emissions: kept };
  }

  private latestUnder(limit: number): Float64Array {
    let latest = this.latest.get(limit);
    if (!latest) {
      latest = this.last.slice(0, limit);
      for (let i = limit - 2; i >= 0; i--) latest[i] = Math.max(latest[i], latest[i + 1]);
      this.latest.set(limit, latest);
    }
    return latest;
  }

  /** Whether receipt unit `unit` can no longer be emitted once every emission
   * before `sequence` has been matched. */
  passed(unit: number, sequence: number): boolean {
    return unit < this.last.length && this.last[unit] < sequence;
  }
}

/** The first and the last sequence a receipt unit can be emitted at in this
 * forest, or null when no cut emits it. */
function emissionRange(unit: { kind: string; key: string }, forest: CanonicalSummaryForest,
  inputs: PickerInputs): [number, number] | null {
  if (unit.kind === 'head') return [-Infinity, -Infinity];
  if (unit.kind === 'tail') return [Infinity, Infinity];
  if (unit.kind === 'raw') {
    const leaf = forest.leaf(unit.key);
    if (!leaf) return null;
    // A tail leaf is emitted after the middle, whatever its sequence.
    if (leaf.externallyAccounted) return inputs.tailChunkIds.has(leaf.id) ? [leaf.sequence, Infinity] : null;
    return leaf.allowedLevels.includes(0) ? [leaf.sequence, leaf.sequence] : null;
  }
  const summary = forest.summary(unit.key);
  if (!summary) return null;
  let first = Infinity, last = -Infinity, split = false;
  const indices = forest.leafIndicesOf(summary), leaves = forest.orderedLeaves();
  for (let k = 0; k < indices.length; k++) {
    const leaf = leaves[indices[k]];
    if (leaf.externallyAccounted || !leaf.allowedLevels.includes(summary.level)) continue;
    first = Math.min(first, leaf.sequence);
    last = Math.max(last, leaf.sequence);
    // A selected ancestor that can't cover this leaf leaves it a hole, and
    // this summary can then be selected over its holes alone, at a later one.
    split ||= leaf.availableLevels.some((level) => level > summary.level && !leaf.allowedLevels.includes(level));
  }
  return first === Infinity ? null : [first, split ? last : first];
}
