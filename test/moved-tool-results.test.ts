/**
 * Tool results that pairing repair moves next to their calls (#371): they are
 * sent in their calls' order, and a message a move leaves empty is dropped
 * where it follows the one that took its results, while the compile still
 * reports it as sent. With anything between them it keeps its placeholder, so
 * that dropping a message never ends a request on the agent's turn.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeFormatter, type ContentBlock } from '@animalabs/membrane';
import { ContextManager } from '../src/context-manager.js';
import { AutobiographicalStrategy } from '../src/strategies/autobiographical.js';
import { KnowledgeStrategy } from '../src/strategies/knowledge.js';
import type { CompileResult } from '../src/types/context.js';

const made: string[] = [];
after(() => { for (const dir of made) if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); });

const KV = { policy: { alpha: 0.7, budgetLowRatio: 0.6, budgetHighRatio: 0.85, budgetUnderLambda: 1_000, budgetOverLambda: 4_000, cacheLambda: 1, cacheScale: 100_000, cacheReadPrice: 0.1, cacheWritePrice: 2, continuityLambda: 1, continuityScale: 100_000, continuityRecencyHalfLifeTokens: 100_000, continuityRecencyFloor: 0.2, continuityStableHalfLife: 16, continuityStableFloor: 0.25 }, tokenBucketSize: 50_000, continuityBucketSize: 50_000, fidelityBucketSize: 100_000, labelCeiling: 100_000, adoptEpsilon: 3_000, treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false, hysteresisCertificate: true };
const selects = {
  hierarchical: { adaptiveResolution: false },
  'kv-unified': { adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV },
  'flat-profile': { adaptiveResolution: true, foldingStrategy: 'flat-profile' },
  'Knowledge, hierarchical': { adaptiveResolution: false, knowledge: true },
  'Knowledge, kv-unified': { adaptiveResolution: true, foldingStrategy: 'kv-unified', kvUnified: KV, knowledge: true },
} as const;

const PLACEHOLDER = '[tool result moved during context repair]';
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'look', input: { path: `${id}.md` } } as ContentBlock);
const result = (id: string, extra: Record<string, unknown> = {}): ContentBlock =>
  ({ type: 'tool_result', toolUseId: id, content: `RESULT ${id}`, ...extra } as ContentBlock);

type Stored = Array<[participant: string, content: ContentBlock[]]>;

async function compileOf(
  select: keyof typeof selects,
  stored: Stored,
  config: Record<string, unknown> = {},
): Promise<{ compiled: CompileResult; ids: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'moved-tool-results-'));
  made.push(dir);
  const { knowledge, ...options } = { knowledge: false, ...selects[select] };
  const settings = { autoTickOnNewMessage: false, headWindowTokens: 0, recentWindowTokens: 1_000_000, ...options, ...config } as ConstructorParameters<typeof AutobiographicalStrategy>[0];
  const strategy = knowledge ? new KnowledgeStrategy(settings) : new AutobiographicalStrategy(settings);
  const manager = await ContextManager.open({ path: join(dir, 'store'), strategy });
  try {
    const ids = stored.map(([participant, content]) => manager.addMessage(participant, content));
    return { compiled: await manager.compile({ maxTokens: 200_000, reserveForResponse: 0 }), ids };
  } finally {
    await manager.close();
  }
}

/** Each sent message as its participant and its blocks' text or call id. */
const shape = (compiled: CompileResult): string[] => compiled.messages.map((m) => `${m.participant}: ${m.content.map((b) =>
  b.type === 'text' ? b.text : b.type === 'tool_use' ? `call ${b.id}` : b.type === 'tool_result' ? `result ${b.toolUseId}` : b.type,
).join(', ')}`);

/** The stored messages each sent message names, as indices into `ids`, and whether each is reported complete. */
const named = (compiled: CompileResult, ids: string[]): string[] => compiled.provenance!.messages.map((source) =>
  source.kind === 'raw' ? source.bodies.map((b) => `${ids.indexOf(b.messageId)}${b.complete ? '' : ' incomplete'}`).join(' + ') : source.kind);

/** The roles `assistant` as the agent's name gives the request's turns on the wire. */
const roles = (compiled: CompileResult, assistant: string): string[] => new NativeFormatter()
  .buildMessages(compiled.messages, { participantMode: 'multiuser', assistantParticipant: assistant })
  .messages.map((m) => m.role);

const asked: Stored[number] = ['User', [text('Look them up.')]];
const done: Stored[number] = ['Claude', [text('All done.')]];

for (const select of Object.keys(selects) as Array<keyof typeof selects>) {
  describe(`tool results moved by pairing repair, ${select}`, () => {
    for (const newest of [false, true]) {
      it(`two results stored as two messages go in their calls' order, with nothing after them in their place${newest ? ', where they are the newest' : ''}`, async () => {
        const stored: Stored = [asked, ['Claude', [call('q1'), call('q2')]], ['User', [result('q1')]], ['User', [result('q2')]]];
        if (!newest) stored.push(done);
        const { compiled, ids } = await compileOf(select, stored);
        assert.deepEqual(shape(compiled), [
          'User: Look them up.',
          'Claude: call q1, call q2',
          'User: result q1, result q2',
          ...(newest ? [] : ['Claude: All done.']),
        ]);
        assert.deepEqual(named(compiled, ids), ['0', '1', '2 + 3', ...(newest ? [] : ['4'])]);
        assert.deepEqual(compiled.provenance!.layout!.units.map((u) => u.k), ids.map(() => 'r'), 'the layout has every message raw');
      });
    }

    it('where the head window ends on a dropped message, its cache marker stays at that end', async () => {
      const stored: Stored = [asked, ['Claude', [call('q1'), call('q2')]], ['User', [result('q1')]], ['User', [result('q2')]]];
      const { compiled } = await compileOf(select, stored, { headWindowTokens: 1_000_000, recentWindowTokens: 0 });
      assert.deepEqual(shape(compiled).slice(2), ['User: result q1, result q2']);
      assert.deepEqual(compiled.messages.map((m) => m.cacheBreakpoint === true), [false, false, true]);
    });

    it('three results stored out of their calls\' order are sent in it', async () => {
      const { compiled, ids } = await compileOf(select, [
        asked,
        ['Claude', [call('q1'), call('q2'), call('q3')]],
        ['User', [result('q3')]],
        ['User', [result('q2')]],
        ['User', [result('q1')]],
        done,
      ]);
      assert.deepEqual(shape(compiled).slice(2), ['User: result q1, result q2, result q3', 'Claude: All done.']);
      assert.deepEqual(named(compiled, ids)[2], '2 + 3 + 4');
    });

    it('a message holding two of the results keeps them in call order around the one moved between them, and stays complete', async () => {
      const { compiled, ids } = await compileOf(select, [
        asked,
        ['Claude', [call('q1'), call('q2'), call('q3')]],
        ['User', [result('q3'), result('q1')]],
        ['User', [result('q2')]],
        done,
      ]);
      assert.deepEqual(shape(compiled)[2], 'User: result q1, result q2, result q3');
      assert.deepEqual(named(compiled, ids), ['0', '1', '2 + 3', '4']);
    });

    it('a stub for a result the store doesn\'t hold goes in its call\'s place', async () => {
      const { compiled } = await compileOf(select, [asked, ['Claude', [call('q1'), call('q2')]], ['User', [result('q1')]], done]);
      assert.deepEqual(shape(compiled).slice(2), ['User: result q1, result q2', 'Claude: All done.']);
    });

    it('a message between the two results stays after both, with the placeholder where the second was', async () => {
      const { compiled, ids } = await compileOf(select, [
        asked,
        ['Claude', [call('q1'), call('q2')]],
        ['User', [result('q1')]],
        ['User', [text('Are you there?')]],
        ['User', [result('q2')]],
        done,
      ]);
      assert.deepEqual(shape(compiled).slice(2), ['User: result q1, result q2', 'User: Are you there?', `User: ${PLACEHOLDER}`, 'Claude: All done.']);
      assert.deepEqual(named(compiled, ids), ['0', '1', '2', '3', '4', '5']);
    });

    for (const agent of ['Claude', 'Agent']) {
      it(`where ${agent}'s own text stands between the call and the newest result, the request still ends on a user turn`, async () => {
        const { compiled, ids } = await compileOf(select, [asked, [agent, [call('q1')]], [agent, [text('Still looking.')]], ['User', [result('q1')]]]);
        assert.deepEqual(shape(compiled).slice(2), ['user: result q1', `${agent}: Still looking.`, `User: ${PLACEHOLDER}`]);
        assert.deepEqual(named(compiled, ids).slice(2), ['other', '2', '3']);
        assert.equal(roles(compiled, agent).at(-1), 'user');
      });

      it(`results stored under ${agent}'s own name are sent as one user turn, with nothing after them`, async () => {
        const { compiled, ids } = await compileOf(select, [asked, [agent, [call('q1'), call('q2')]], [agent, [result('q1')]], [agent, [result('q2')]]]);
        assert.deepEqual(shape(compiled).slice(2), ['user: result q1, result q2']);
        assert.deepEqual(named(compiled, ids), ['0', '1', '2 + 3']);
        assert.deepEqual(roles(compiled, agent), ['user', 'assistant', 'user']);
      });

      it(`where the first result shares ${agent}'s message with the calls and text, the placeholder still ends the request`, async () => {
        const { compiled } = await compileOf(select, [
          asked,
          [agent, [call('q1'), call('q2'), result('q1'), text('One back.')]],
          ['User', [result('q2')]],
        ]);
        assert.equal(shape(compiled).at(-1), `User: ${PLACEHOLDER}`);
        assert.equal(roles(compiled, agent).at(-1), 'user');
      });
    }

    it('a note after the first result stays behind the results, and the second result\'s message is dropped', async () => {
      const { compiled, ids } = await compileOf(select, [
        asked,
        ['Claude', [call('q1'), call('q2')]],
        ['User', [result('q1'), text('Slow disk.')]],
        ['User', [result('q2')]],
      ]);
      assert.deepEqual(shape(compiled).slice(2), ['User: result q1, result q2, Slow disk.']);
      assert.deepEqual(named(compiled, ids), ['0', '1', '2 + 3']);
      assert.equal(roles(compiled, 'Claude').at(-1), 'user');
    });

    for (const [which, later, judged] of [
      ['the first', false, '2 incomplete + 3'],
      ['both, for a newer image', true, '2 incomplete + 3 incomplete'],
    ] as const) {
      it(`each result message is judged by itself where images are stripped from ${which}`, async () => {
        const image = (data: string): ContentBlock => ({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data } } as ContentBlock);
        const shot = (id: string, data: string): ContentBlock => result(id, { content: [image(data)] });
        const stored: Stored = [
          asked,
          ['Claude', [call('q1'), call('q2')]],
          ['User', [shot('q1', 'AAAA')]],
          ['User', [shot('q2', 'BBBB')]],
          done,
        ];
        if (later) stored.push(['User', [image('CCCC')]]);
        const { compiled, ids } = await compileOf(select, stored, { maxLiveImages: 1 });
        const sent = JSON.stringify(compiled.messages);
        assert.deepEqual([sent.includes('AAAA'), sent.includes('BBBB')], [false, !later], 'premise: the older images are stripped');
        assert.deepEqual(named(compiled, ids)[2], judged);
      });
    }

    for (const [how, first, second] of [
      ['parts them', ['q1', 'q3'], 'q2'],
      ['turns them round', ['q2', 'q1'], 'q3'],
    ] as const) {
      it(`results that shared a raw replay form give it up where the new order ${how}`, async () => {
        const raw = { rawXml: '<function_results>two results</function_results>' };
        const { compiled, ids } = await compileOf(select, [
          asked,
          ['Claude', [call('q1'), call('q2'), call('q3')]],
          ['User', first.map((id) => result(id, raw))],
          ['User', [result(second)]],
          done,
        ]);
        assert.deepEqual(compiled.messages[2]!.content, [result('q1'), result('q2'), result('q3')]);
        assert.deepEqual(named(compiled, ids)[2], '2 + 3');
      });
    }
  });
}
