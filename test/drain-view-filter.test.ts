/**
 * The scripts that write to a store, on one whose agent was opened with a
 * `viewFilter` (#611): the drain and the zero-recall surgery see what
 * agent-framework shows the agent, and go no further where a summary stands
 * over messages only another filter can have hidden; external-memory's
 * request holds what the agent sees; and the scripts that don't compress open
 * the store whatever it hid, and leave its memory alone.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JsStore } from '@animalabs/chronicle';

import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/strategy.js';

const NS = 'agents/agent';
const WINDOWS = { headWindowTokens: 0, recentWindowTokens: 500 };
const dir = mkdtempSync(join(tmpdir(), 'drain-view-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const recipe = join(dir, 'recipe.json');
writeFileSync(recipe, JSON.stringify({ agent: { strategy: WINDOWS } }));

/** agent-framework's mark of a tuned-out message, and one only a host of its own reads. */
const TUNED_OUT = { tuneOut: { epochId: 'e1' } };
const OWN_MARK = { ownMark: true };

/**
 * A store its agent wrote without seeing the messages marked `mark`: 33–44,
 * inside an L2, and 210–221, which nothing covers yet. The visible messages
 * from 200 on wait for compression.
 */
async function seed(path: string, mark: Record<string, unknown>, presented: boolean, namespace?: string): Promise<{ hidden: Set<string>; summaries: SummaryEntry[] }> {
  const key = Object.keys(mark)[0]!;
  const strategy = new AutobiographicalStrategy({ compressionModel: 'stub', adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, ...WINDOWS });
  const manager = await ContextManager.open({
    path, strategy, ...(namespace ? { namespace } : {}), viewFilter: (m) => !m.metadata?.[key],
    membrane: { complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'A short memory.' }] }) } as never,
  });
  const hidden = new Set<string>();
  const add = (i: number): void => {
    const hide = (i >= 33 && i < 45) || (i >= 210 && i < 222);
    const id = manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `${hide ? 'HELD' : 'note'} ${i} ${'abc '.repeat(290)}` }], hide ? mark : undefined);
    if (hide) hidden.add(id);
    if (presented) manager.presentRows([id]);
  };
  for (let i = 0; i < 200; i++) add(i);
  for (let i = 0; i < 100; i++) await manager.tick();
  for (let i = 200; i < 260; i++) add(i);
  manager.close();
  const summaries = state<SummaryEntry>(path, namespace, 'summaries');
  assert.ok(summaries.some((s) => s.level === 2), 'premise: the store has an L2');
  return { hidden, summaries };
}

function state<T>(path: string, namespace: string | undefined, name: 'summaries' | 'chunks'): T[] {
  const store = JsStore.open({ path });
  try { return store.getStateJson(`${namespace ?? 'default'}/autobio:${name}`) as T[]; } finally { store.close(); }
}
const ids = (summaries: SummaryEntry[]): string[] => summaries.map((s) => s.id);

const requests = join(dir, 'requests');
/** Loaded before a script: each request goes to a file, and gets an answer. */
const ANSWERS = `data:text/javascript,${encodeURIComponent(`
import { appendFileSync } from 'node:fs';
import { AutobiographicalStrategy } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/src/index.js')).href)};
AutobiographicalStrategy.prototype.callProvider = async function (...args) {
  appendFileSync(${JSON.stringify(requests)}, args.map((a) => { try { return JSON.stringify(a) ?? ''; } catch { return ''; } }).join(' ') + '\\n');
  return { stopReason: 'end_turn', content: [{ type: 'text', text: 'what happened here, in a few words' }] };
};
`)}`;
const run = (script: string, ...args: string[]) =>
  // external-memory takes the request where ANSWERS would answer it.
  spawnSync(process.execPath, [...(script === 'external-memory' ? [] : ['--import', ANSWERS]), join(process.cwd(), `dist/scripts/${script}.js`), ...args], {
    encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: 'unused (test)', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' },
  });
const drain = (path: string) => {
  rmSync(requests, { force: true });
  const r = run('drain-autobiographical', path, NS, '--apply', '--model=stub', '--participant=agent', `--recipe=${recipe}`);
  const events = r.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
  return { ...r, events, sent: existsSync(requests) ? readFileSync(requests, 'utf8') : '' };
};

for (const presented of [false, true]) describe(`a store with hidden messages, ${presented ? 'rows presented' : 'none presented'}`, () => {
  it('the drain compresses what the agent sees, keeps its summaries, and says what it left out', async () => {
    const path = join(dir, `drain-${presented}`);
    const { hidden, summaries } = await seed(path, TUNED_OUT, presented, NS);
    const r = drain(path);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual([r.events[0]?.event, r.events[0]?.hiddenMessages, r.events.at(-1)?.stopped], ['start', 24, 'drained']);
    assert.match(r.stderr, /left out 24 message\(s\) whose metadata says agent-framework hides them from agents\/agent\. The store doesn't say what a viewFilter of the host's own hides/);
    assert.match(r.sent, /note 205 /, 'premise: it compressed the waiting messages');
    assert.doesNotMatch(r.sent, /HELD/);
    const now = state<SummaryEntry>(path, NS, 'summaries');
    assert.ok(now.length > summaries.length);
    for (const id of ids(summaries)) assert.ok(ids(now).includes(id), `${id} is kept`);
    assert.ok(!state<{ sourceIds: string[] }>(path, NS, 'chunks').some((c) => c.sourceIds.some((id) => hidden.has(id))), 'no chunk holds a hidden message');
  });

  it('the drain does not start where a summary stands over messages it can\'t tell the host hides', async () => {
    const path = join(dir, `drain-own-${presented}`);
    const { summaries } = await seed(path, OWN_MARK, presented, NS);
    const chunks = state(path, NS, 'chunks');
    const r = drain(path);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.deepEqual(r.events, [{ event: 'finish', completed: false, stopped: 'not-started', hiddenMessages: 0 }]);
    assert.match(r.stderr, /not drained \(not-started\): these stand over messages no chunk record owns, .*\n {2}L2 L2-\d+: .* 12 hole\(s\)[^]*viewFilter of the host's own/);
    assert.equal(r.sent, '');
    assert.deepEqual(state(path, NS, 'summaries'), summaries);
    assert.deepEqual(state(path, NS, 'chunks'), chunks);
  });

  it('the drain does not start where a waiting chunk stands over such messages', async () => {
    const path = join(dir, `drain-waiting-${presented}`);
    const strategy = new AutobiographicalStrategy({ compressionModel: 'stub', adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, ...WINDOWS });
    const manager = await ContextManager.open({ path, strategy, namespace: NS, viewFilter: (m) => !m.metadata?.ownMark, membrane: {} as never });
    for (let i = 0; i < 40; i++) {
      const id = manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: `message ${i} ${'abc '.repeat(290)}` }], i >= 4 && i < 7 ? OWN_MARK : undefined);
      if (presented) manager.presentRows([id]);
    }
    await manager.compile();
    manager.close();
    const chunks = state<{ id: string }>(path, NS, 'chunks');
    const r = drain(path);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.events.at(-1)?.stopped, 'not-started');
    assert.match(r.stderr, new RegExp(`\\n {2}waiting chunk ${chunks[0]!.id}: \\d+ messages .*, 3 hole\\(s\\)\\n`));
    assert.equal(r.sent, '');
    assert.deepEqual(state(path, NS, 'chunks'), chunks);
  });

  it('the drain does not start where such messages are too few to fill a chunk', async () => {
    for (const compressed of [false, true]) {
      const path = join(dir, `drain-few-${compressed}-${presented}`);
      const strategy = new AutobiographicalStrategy({ compressionModel: 'stub', adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, ...WINDOWS });
      const manager = await ContextManager.open({
        path, strategy, namespace: NS, viewFilter: (m) => !m.metadata?.ownMark,
        membrane: { complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'A short memory.' }] }) } as never,
      });
      // Three chunks of four visible messages, message 2 hidden inside the first, and a short recent one.
      for (let i = 0; i < 14; i++) {
        const id = manager.addMessage(i % 2 ? 'agent' : 'user', [{ type: 'text', text: i === 13 ? 'last' : `${i === 2 ? 'HELD' : 'note'} ${i} ${'abc '.repeat(900)}` }], i === 2 ? OWN_MARK : undefined);
        if (presented) manager.presentRows([id]);
      }
      await manager.compile();
      if (compressed) await manager.tick();
      manager.close();
      const chunks = state<{ id: string; sourceIds: string[] }>(path, NS, 'chunks'), summaries = state<SummaryEntry>(path, NS, 'summaries');
      assert.deepEqual(chunks.map((c) => c.sourceIds.length), [4, 4, 4], 'premise: the records own every visible message but the last');
      assert.equal((summaries ?? []).length > 0, compressed, 'premise');
      const r = drain(path);
      assert.equal(r.sent, '');
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(r.events.at(-1)?.stopped, 'not-started');
      assert.match(r.stderr, compressed ? /\n {2}L1 L1-\d+: 4 leaves .*, 1 hole\(s\)/ : new RegExp(`\\n {2}waiting chunk ${chunks[0]!.id}: 4 messages .*, 1 hole\\(s\\)\\n`));
      assert.deepEqual(state(path, NS, 'summaries'), summaries);
      assert.deepEqual(state(path, NS, 'chunks'), chunks);
    }
  });

  it('external-memory exports a request without the messages agent-framework hides, and says so', async () => {
    const path = join(dir, `external-${presented}`);
    await seed(path, TUNED_OUT, presented, NS);
    const out = join(dir, 'export.json');
    // One of a full size: the last is short, and no request is made for it.
    const waiting = state<{ id: string; compressed: boolean; sourceIds: string[] }>(path, NS, 'chunks').filter((c) => !c.compressed && c.sourceIds.length >= 10).at(-1)!;
    const r = run('external-memory', 'export-request', path, '--namespace', NS, '--chunk', waiting.id, '--out', out, '--model', 'stub', '--participant', 'agent', '--recipe', recipe);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /left out 24 message\(s\).*the request can hold messages the agent never saw/);
    const request = readFileSync(out, 'utf8');
    assert.match(request, /note 205 /, 'premise: the request holds raw history');
    assert.doesNotMatch(request, /HELD/);
  });

  it('the scripts that only read the memory drop and record nothing', async () => {
    const path = join(dir, `readers-${presented}`);
    const { summaries } = await seed(path, OWN_MARK, presented);
    const chunks = state(path, undefined, 'chunks');
    for (const [script, ...args] of [
      ['export-picker-inputs', path, '--out', join(dir, 'picker.json')],
      ['dump-compression-prompt', path, 'L1-5', join(dir, 'prompt.md')],
      ['prep-faithfulness-check', path, join(dir, 'faithfulness')],
    ] as const) {
      const r = run(script, ...args);
      assert.equal(r.status, 0, script + r.stderr);
      assert.deepEqual(state(path, undefined, 'summaries'), summaries, script);
      assert.deepEqual(state(path, undefined, 'chunks'), chunks, script);
    }
  });

  it('the drain does not start where most chunk records hold only hidden messages, as the agent compresses nothing there', async () => {
    const path = join(dir, `drain-halted-${presented}`);
    const { hidden, summaries } = await seed(path, TUNED_OUT, presented, NS);
    const store = JsStore.open({ path });
    const held = [...hidden], records = store.getStateJson(`${NS}/autobio:chunks`) as unknown[];
    store.setStateJson(`${NS}/autobio:chunks`, [...records, ...held.map((id, i) => ({ id: `c-held-${i}`, sourceIds: [id], compressed: false }))]);
    store.close();
    assert.ok(records.length < held.length, 'premise: most records hold only hidden messages');
    const r = drain(path);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.events.at(-1)?.stopped, 'not-started');
    assert.match(r.stderr, /not drained \(not-started\): most chunk records hold no message the agent sees/);
    assert.equal(r.sent, '');
    assert.deepEqual(state(path, NS, 'summaries'), summaries);
  });

  it('the zero-recall surgery opens the store as the drain does', async () => {
    const tools = join(dir, 'tools.json');
    writeFileSync(tools, '[]');
    const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
    for (const [mark, said] of [[TUNED_OUT, /parent branch mismatch main/], [OWN_MARK, /these stand over messages no chunk record owns/]] as const) {
      const path = join(dir, `surgery-${Object.keys(mark)[0]}-${presented}`);
      const { summaries } = await seed(path, mark, presented, NS);
      const config = join(dir, 'op.json');
      // The wrong parent branch stops it right after its open.
      writeFileSync(config, JSON.stringify({
        storePath: path, namespace: NS, branchName: 'surgery/x', expectedParentBranch: 'not-main', expectedRecordsSha256: sha256(join(path, 'records.log')),
        toolsPath: tools, expectedToolsSha256: sha256(tools), targetChunkIndex: 0, expectedSourceRange: ['a', 'b'], expectedQuarantineKey: 'k',
        summaryParticipant: 'agent', strategyConfig: { adaptiveResolution: true, ...WINDOWS }, receiptPath: join(dir, 'receipt.json'), acknowledgeStoppedCopiedOrBackedUpStore: true,
      }));
      const r = run('one-shot-zero-recall-surgery', '--config', config, '--execute');
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, said);
      assert.deepEqual(ids(state<SummaryEntry>(path, NS, 'summaries')), ids(summaries));
    }
  });

  it('the think-echo scripts read and edit the messages, and leave the memory alone', async () => {
    const path = join(dir, `echo-${presented}`);
    await seed(path, OWN_MARK, presented);
    const manager = await ContextManager.open({ path });
    const added = [
      manager.addMessage('agent', [{ type: 'tool_use', id: 't1', name: 'think', input: { content: 'a thought' } }]),
      manager.addMessage('user', [{ type: 'tool_result', toolUseId: 't1', content: JSON.stringify({ ok: true, content: 'a thought' }) }]),
    ];
    if (presented) manager.presentRows(added);
    manager.close();
    const memory = () => [state(path, undefined, 'summaries'), state(path, undefined, 'chunks')];
    const before = memory();
    const scan = run('scan-think-echo', path);
    assert.equal(scan.status, 0, scan.stderr);
    const dry = run('repair-think-echo', path);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Messages to repair: 1/);
    const applied = run('repair-think-echo', path, '--apply');
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /Messages repaired: 1/);
    assert.deepEqual(memory(), before);
    const after = await ContextManager.open({ path });
    assert.deepEqual(after.getMessage(added[1]!)?.content, [{ type: 'tool_result', toolUseId: 't1', content: '{"ok":true}' }]);
    after.close();
  });
});
