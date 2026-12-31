import type { ContextEntry } from './types/index.js';

/** Where a request's message-level cache markers go. See {@link planCacheMarkers}. */
export interface CacheMarkerPlan {
  /**
   * The content identity of each entry, in order: `previousKeys` for the next
   * plan, once this request is committed. They hold the entries' full
   * content, so treat them as such.
   */
  keys: string[];
  /**
   * The indexes of the entries to mark, ascending, at most two: the last
   * entry of the prefix unchanged since `previousKeys`, if there is one, and
   * the last entry. Empty for no entries.
   */
  markers: number[];
}

/**
 * Plans the cache markers of a request whose window grows at its end: the
 * placement `WindowedPassthroughStrategy` uses, for a strategy that renders
 * its own entries. It names the end of the prefix shared with the previous
 * request, since Anthropic's backward search covers only ~20 blocks, and the
 * end of this one, for the next to reuse.
 *
 * Pure: it neither writes to `entries` or `previousKeys` nor keeps anything,
 * so a preview can plan as often as it likes. The caller sets `cacheMarker`
 * on its own entries, clearing any it set before, and keeps `keys` only when
 * the request is committed.
 *
 * @param entries the entries as they will be sent, after any shaping
 * @param previousKeys `keys` of the last committed request's plan, or null
 *   when there is none (a first compile, a branch change): only the end is
 *   marked then
 */
export function planCacheMarkers(
  entries: ReadonlyArray<Readonly<Pick<ContextEntry, 'participant' | 'content'>>>,
  previousKeys: readonly string[] | null,
): CacheMarkerPlan {
  // Bytes are what the provider hashes: key on participant + content.
  const keys = entries.map((e) => `${e.participant} ${JSON.stringify(e.content)}`);
  const n = keys.length;
  if (n === 0) return { keys, markers: [] };
  let stable = 0;
  if (previousKeys) {
    while (stable < n && stable < previousKeys.length && keys[stable] === previousKeys[stable]) stable++;
  }
  const markers: number[] = [];
  // The previous request's cached prefix, named explicitly.
  if (stable > 0 && stable < n) markers.push(stable - 1);
  markers.push(n - 1); // end → pure-append reuse
  return { keys, markers };
}
