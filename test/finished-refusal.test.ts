import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContentBlock } from '@animalabs/membrane';
import { AutobiographicalStrategy, ContextManager } from '../src/index.js';
import type { AutobiographicalOptions } from '../src/types/index.js';
import { FOLDING_MODES } from './_harness/folding-modes.js';

const root = mkdtempSync(join(tmpdir(), 'finished-refusal-'));
after(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;

type Message = [participant: string, content: ContentBlock[]];
const text = (t: string): ContentBlock => ({ type: 'text', text: t });
const call = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'look', input: { at: id } });

const BUDGET = { maxTokens: 100_000, reserveForResponse: 0 };
async function open(options: AutobiographicalOptions, messages: Message[]) {
  const strategy = new AutobiographicalStrategy({ headWindowTokens: 0, compressionModel: 'mock', ...options });
  const manager = await ContextManager.open({ path: join(root, `store-${stores++}`), strategy });
  for (const [participant, content] of messages) manager.addMessage(participant, content);
  return { strategy, manager };
}

describe('a refused compile leaves the presentation a submission binds to', () => {
  it('kv-unified: a submission begun after a refusal for the stub of an unanswered call is the last request sent', async () => {
    const [, options] = FOLDING_MODES.find(([mode]) => mode === 'kv-unified')!;
    const { manager, strategy } = await open(options, [['User', [text('hi')]]]);
    await manager.compile(BUDGET);
    manager.addMessage('Claude', [call('a')]);
    manager.addMessage('User', [text('go')]);
    let refused = '';
    for (let requestLimitTokens = 20; !/^The tool-result stubs/.test(refused) && requestLimitTokens < 200; requestLimitTokens++) {
      await manager.compile(BUDGET, undefined, { requestOverhead: {}, requestLimitTokens }).catch((error: Error) => { refused = error.message; });
    }
    assert.match(refused, /^The tool-result stubs/);
    strategy.beginKvUnifiedSubmission({ submissionId: 's1', requestHash: 'wire', layoutHash: 'layout' });
    strategy.reportKvUnifiedAccepted({ submissionId: 's1' });
    const { kvUnifiedReceipts } = strategy as unknown as { kvUnifiedReceipts: { leaves: ReadonlyMap<string, unknown> } };
    assert.equal(kvUnifiedReceipts.leaves.size, 1, 'the one message that was sent');
    manager.close();
  });
});

// With positionedRecallPairs false, the select checks the combined pair as the
// cap cut it and returns, and compile's own check of the request limit counts
// each summary's stored tokens (#593).
describe('a compile refused over its request limit leaves the render stats of the last successful one', () => {
  class SeedableStrategy extends AutobiographicalStrategy {
    seed(leaves: string[]): void {
      this.pushSummary({
        id: 'L1-0', level: 1, content: 'what happened on the road to the mill. '.repeat(20), tokens: 200,
        sourceLevel: 0, sourceIds: leaves, sourceRange: { first: leaves[0]!, last: leaves.at(-1)! }, created: 0,
      });
    }
  }
  const LATE = /^The compiled request would hold/;
  const limited = (requestLimitTokens: number) => ({ requestOverhead: {}, requestLimitTokens });

  async function seeded() {
    const strategy = new SeedableStrategy({
      adaptiveResolution: false, positionedRecallPairs: false, maxMessageTokens: 20,
      headWindowTokens: 0, recentWindowTokens: 8, compressionModel: 'mock',
    });
    const manager = await ContextManager.open({ path: join(root, `store-${stores++}`), strategy });
    const ids = Array.from({ length: 6 }, (_, i) => manager.addMessage('User', [text(`old turn ${i}`)]));
    manager.addMessage('User', [text('the newest turn')]);
    strategy.seed(ids);
    return manager;
  }

  it('none where no compile has succeeded', async () => {
    const manager = await seeded();
    await assert.rejects(manager.compile(BUDGET, undefined, limited(150)), { message: LATE });
    assert.equal(manager.getRenderStats(), null);
    manager.close();
  });

  it('the last successful one\'s, after a refusal, dry or live', async () => {
    const manager = await seeded();
    const succeeded = await manager.compile(BUDGET, undefined, limited(1000));
    await assert.rejects(manager.compile(BUDGET, undefined, { ...limited(150), dryRun: true }), { message: LATE });
    assert.equal(manager.getRenderStats(), succeeded.renderStats);
    await assert.rejects(manager.compile(BUDGET, undefined, limited(150)), { message: LATE });
    assert.equal(manager.getRenderStats(), succeeded.renderStats);
    manager.close();
  });
});
