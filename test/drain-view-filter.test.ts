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
import { JsStore } from '@animalabs/chronicle';

import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { SummaryEntry } from '../src/types/strategy.js';

const NS = 'agents/agent';
const WINDOWS = { headWindowTokens: 0, recentWindowTokens: 500 };
const STRATEGY = { compressionModel: 'stub', adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, ...WINDOWS };
const dir = mkdtempSync(join(tmpdir(), 'drain-view-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const recipe = join(dir, 'recipe.json');
writeFileSync(recipe, JSON.stringify({ agent: { strategy: WINDOWS } }));

/** agent-framework's mark of a tuned-out message, and one only a host of its own reads. */
const TUNED_OUT = { tuneOut: { epochId: 'e1' } };
const OWN_MARK = { ownMark: true };

/**
 * A store its agent wrote without seeing the messages marked `mark`: 33–44,
 * inside an L2, and 213–224, inside a waiting chunk. The visible messages
 * from 200 on wait for compression.
 */
async function seed(path: string, mark: Record<string, unknown>, presented: boolean, namespace?: string): Promise<{ hidden: Set<string>; summaries: SummaryEntry[] }> {
  const key = Object.keys(mark)[0]!;
  const strategy = new AutobiographicalStrategy(STRATEGY);
  const manager = await ContextManager.open({
    path, strategy, ...(namespace ? { namespace } : {}), viewFilter: (m) => !m.metadata?.[key],
    membrane: { complete: async () => ({ stopReason: 'end_turn', content: [{ type: 'text', text: 'A short memory.' }] }) } as never,
  });
  const hidden = new Set<string>();
  const add = (i: number): void => {
    const hide = (i >= 33 && i < 45) || (i >= 213 && i < 225);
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
import { Membrane } from ${JSON.stringify(import.meta.resolve('@animalabs/membrane'))};
Membrane.prototype.complete = async function (request) {
  appendFileSync(${JSON.stringify(requests)}, JSON.stringify(request) + '\\n');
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
    const strategy = new AutobiographicalStrategy(STRATEGY);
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
    assert.match(r.stderr, /not drained \(not-started\): most chunk records hold no message the agent sees.*use a copy from before that open/);
    assert.equal(r.sent, '');
    assert.deepEqual(state(path, NS, 'summaries'), summaries);
  });

  it('the zero-recall surgery sends what the agent sees, and does not start where the drain would not', async () => {
    const tools = join(dir, 'tools.json');
    writeFileSync(tools, '[]');
    const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
    const surgery = (path: string, target: object) => {
      const config = join(dir, 'op.json'), receiptPath = join(dir, 'receipt.json');
      for (const file of [requests, receiptPath]) rmSync(file, { force: true });
      writeFileSync(config, JSON.stringify({
        storePath: path, namespace: NS, branchName: 'surgery/x', expectedParentBranch: 'main', expectedRecordsSha256: sha256(join(path, 'records.log')),
        toolsPath: tools, expectedToolsSha256: sha256(tools), ...target,
        summaryParticipant: 'agent', strategyConfig: STRATEGY, receiptPath, acknowledgeStoppedCopiedOrBackedUpStore: true,
      }));
      return { ...run('one-shot-zero-recall-surgery', '--config', config, '--execute'), receiptPath };
    };

    const own = join(dir, `surgery-own-${presented}`);
    const before = (await seed(own, OWN_MARK, presented, NS)).summaries;
    const refused = surgery(own, { targetChunkIndex: 0, expectedSourceRange: ['a', 'b'], expectedQuarantineKey: 'k' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /these stand over messages no chunk record owns/);
    assert.ok(!existsSync(requests));
    assert.deepEqual(state(own, NS, 'summaries'), before);

    const path = join(dir, `surgery-${presented}`);
    const { hidden, summaries } = await seed(path, TUNED_OUT, presented, NS);
    // The model refuses every waiting chunk; the surgery takes the one around the hidden 213-224.
    const strategy = new AutobiographicalStrategy(STRATEGY);
    const manager = await ContextManager.open({
      path, strategy, namespace: NS, viewFilter: (m) => !m.metadata?.tuneOut,
      membrane: { complete: async () => ({ stopReason: 'refusal', content: [] }) } as never,
    });
    for (let i = 0; i < 10; i++) await manager.tick();
    const { keys, spans } = strategy.getCompressionQuarantineStatus();
    const around = [...hidden].map(Number).at(-1)!;
    const at = spans.findIndex((span) => Number(span.firstMessageId) < around && around < Number(span.lastMessageId));
    assert.ok(at >= 0, 'premise: a quarantined chunk stands around hidden messages');
    const { firstMessageId, lastMessageId } = spans[at]!;
    const { chunks } = strategy as unknown as { chunks: Array<{ index: number; messages: Array<{ id: string }> }> };
    const targetChunkIndex = chunks.find((c) => c.messages[0]!.id === firstMessageId)!.index;
    manager.close();

    const r = surgery(path, { targetChunkIndex, expectedSourceRange: [firstMessageId, lastMessageId], expectedQuarantineKey: keys[at] });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const sent = readFileSync(requests, 'utf8');
    assert.equal(sent.trimEnd().split('\n').length, 1, 'one request');
    assert.match(sent, /note 212 .*note 225 /, 'premise: the request holds the history around the hidden messages');
    assert.doesNotMatch(sent, /HELD/);
    assert.doesNotMatch(sent, /\[CM\] Recall memory/);
    const receipt = JSON.parse(readFileSync(r.receiptPath, 'utf8')) as { call: { removedRecallIds: string[] }; after: { branch: { name: string }; newSummaries: SummaryEntry[] } };
    assert.ok(receipt.call.removedRecallIds.length > 0);
    assert.equal(receipt.after.branch.name, 'surgery/x');
    assert.deepEqual(ids(state<SummaryEntry>(path, NS, 'summaries')), [...ids(summaries), ...ids(receipt.after.newSummaries)]);
    assert.equal(receipt.after.newSummaries.length, 1);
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
