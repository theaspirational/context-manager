import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, WindowedPassthroughStrategy, planCacheMarkers, type ContextEntry } from '../src/index.js';

const dirs: string[] = [];
function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cm-plan-markers-'));
  dirs.push(dir);
  return join(dir, 'store');
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];
const entry = (t: string, participant = 'u'): ContextEntry => ({ index: 0, participant, content: text(t) });
const entries = (...ts: string[]): ContextEntry[] => ts.map((t) => entry(t));
const keysOf = (...ts: string[]): string[] => planCacheMarkers(entries(...ts), null).keys;
const marks = (now: string[], before: string[] | null): number[] =>
  planCacheMarkers(entries(...now), before && keysOf(...before)).markers;

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

describe('planCacheMarkers: placement', () => {
  it('marks nothing for no entries, whatever was committed before', () => {
    assert.deepEqual(planCacheMarkers([], null), { keys: [], markers: [] });
    assert.deepEqual(planCacheMarkers([], keysOf('a')), { keys: [], markers: [] });
  });

  it('marks the end only with no previous request, or an empty one', () => {
    assert.deepEqual(marks(['a', 'b', 'c'], null), [2]);
    assert.deepEqual(marks(['a', 'b', 'c'], []), [2]);
  });

  it('marks the previous end and the new end after an append', () => {
    assert.deepEqual(marks(['a', 'b', 'c', 'd'], ['a', 'b']), [1, 3]);
  });

  it('marks one entry once when the prefix ends where the request does', () => {
    assert.deepEqual(marks(['a', 'b'], ['a', 'b']), [1], 'unchanged');
    assert.deepEqual(marks(['a', 'b'], ['a', 'b', 'c']), [1], 'cut back to a prefix');
  });

  it('marks the entry before an edit, and the end only when the first entry changed', () => {
    assert.deepEqual(marks(['a', 'b', 'C', 'd'], ['a', 'b', 'c', 'd']), [1, 3]);
    assert.deepEqual(marks(['a', 'b', 'C'], ['a', 'b', 'c']), [1, 2], 'the last entry edited');
    assert.deepEqual(marks(['A', 'b', 'c'], ['a', 'b', 'c']), [2]);
    assert.deepEqual(marks(['b', 'c'], ['a', 'b', 'c']), [1], 'the front dropped');
  });

  it('tells entries apart by participant and content, and nothing else', () => {
    const before = planCacheMarkers([entry('a'), entry('b')], null).keys;
    assert.deepEqual(planCacheMarkers([entry('a'), entry('b', 'v'), entry('c')], before).markers, [0, 2]);
    const relabelled = [{ ...entry('a'), index: 7, sourceMessageId: 'x', cacheMarker: true }, entry('b'), entry('c')];
    assert.deepEqual(planCacheMarkers(relabelled, before).markers, [1, 2]);
  });
});

describe('planCacheMarkers: a dry caller', () => {
  it('plans the same each time from frozen entries and keys, and changes neither', () => {
    const before = deepFreeze(keysOf('a', 'b'));
    const now = deepFreeze(entries('a', 'b', 'c').map((e, i) => ({ ...e, cacheMarker: i === 0 })));
    const saved = JSON.stringify([now, before]);
    const first = planCacheMarkers(now, before);
    first.keys.push('the caller owns what it was given');
    first.markers.length = 0;
    const again = planCacheMarkers(now, before);
    assert.deepEqual(again, { keys: keysOf('a', 'b', 'c'), markers: [1, 2] });
    assert.equal(JSON.stringify([now, before]), saved);
  });
});

describe('planCacheMarkers: parity with WindowedPassthroughStrategy', () => {
  it('plans the markers each compile that sends places, through appends, an edit and previews', async () => {
    const manager = await ContextManager.open({ path: freshPath(), strategy: new WindowedPassthroughStrategy() });
    let committed: string[] | null = null;
    const seen: number[][] = [];
    const step = async (): Promise<void> => {
      const dry = await manager.compile(undefined, undefined, { dryRun: true });
      assert.ok(dry.messages.every((m) => !m.cacheBreakpoint), 'a preview is not marked');
      const previewed = planCacheMarkers(dry.messages, committed);
      const sent = await manager.compile();
      const plan = planCacheMarkers(sent.messages, committed);
      assert.deepEqual(previewed, plan, 'a preview plans what the send then does');
      assert.deepEqual(sent.messages.flatMap((m, i) => (m.cacheBreakpoint ? [i] : [])), plan.markers);
      committed = plan.keys;
      seen.push(plan.markers);
    };

    await step();
    manager.addMessage('u', text('a'));
    const b = manager.addMessage('u', text('b'));
    await step();
    manager.addMessage('u', text('c'));
    manager.addMessage('u', text('d'));
    await step();
    await step();
    manager.editMessage(b, text('B'));
    await step();
    assert.deepEqual(seen, [[], [1], [1, 3], [3], [0, 3]]);
    await manager.close();
  });
});
