/**
 * The bridge a topic change without a text stores
 * (generateTransitionSummary, resetHeadWindow): its answer is judged as a
 * chunk's or a merge's is, its request lists only summaries that aren't
 * merged yet, and nothing is asked where there is nothing to summarize. On a
 * failure nothing is stored and the head window stays where it was (#555).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import type { ContentBlock } from '@animalabs/membrane';
import { ContextManager, PassthroughStrategy } from '../src/index.js';
import { Fixture, answer, assertCarried, dir, first, quietly } from './fixtures/merge-quarantine-fixture.js';

const text = (value: string): ContentBlock => ({ type: 'text', text: value });

/** What a reset would change: the stored messages and where the head window starts. */
const standing = (fx: Fixture) => ({
  stored: fx.ctx.messageStore.getAll().map((m) => m.id),
  headStart: (fx.strategy as unknown as { headWindowStartId: string | null }).headWindowStartId,
});

/** A store with text in its head window and an earlier topic change behind it. */
async function withHead(name: string, config: Record<string, unknown> = {}): Promise<Fixture> {
  const fx = await Fixture.open(join(dir, name), { headWindowTokens: 1000, ...config });
  fx.add(2);
  await quietly(() => fx.manager.resetHeadWindow('an earlier topic'));
  fx.add(2);
  return fx;
}

describe('a topic change without a text', () => {
  const unusable: Array<[string, unknown, RegExp]> = [
    ['a refusal', answer('refusal'), /the model refused \(stop=refusal\)/],
    ['a refusal with text', answer('refusal', [text('I can\'t help with that.')]), /the model refused \(stop=refusal\)/],
    ['an answer cut off at the token limit', answer('max_tokens', [text('We had just decided to')]), /incomplete \(stop=max_tokens\)/],
    ['an answer without text', answer('end_turn', [text(' \n')]), /has no text \(stop=end_turn\)/],
    ['an answer without a stop reason', { content: [text('A bridge.')] }, /malformed \(stop=none\)/],
    ['an answer that is all <thinking>', answer('end_turn', [text('<thinking>What did we do?</thinking>')]), /only <thinking> text/],
  ];
  for (const [index, [what, response, why]] of unusable.entries()) {
    it(`stores nothing and leaves the head window where it was on ${what}`, async () => {
      const fx = await withHead(`unusable-${index}`);
      fx.state.respond = () => response;
      const before = standing(fx);
      assert.ok(before.headStart, 'premise: the head window starts at the earlier topic change');
      for (const ask of [() => fx.manager.resetHeadWindow(), () => fx.manager.generateTransitionSummary()]) {
        await quietly(() => assert.rejects(ask(), (error: Error) => {
          assert.match(error.message, /^No transition summary was written: .*Nothing was stored and the head window wasn't reset; pass the transition text yourself$/);
          assert.match(error.message, why);
          return true;
        }));
        assert.deepEqual(standing(fx), before);
      }
      assert.equal(fx.sent.length, 2, 'each was asked once');

      fx.state.respond = () => undefined;
      const { result: summary } = await quietly(() => fx.manager.resetHeadWindow());
      const last = fx.ctx.messageStore.getAll().at(-1)!;
      assert.deepEqual(last.content, [text(`[Topic Transition]\n\n${summary}`)], 'control: a complete answer is stored');
      assert.equal(standing(fx).headStart, last.id, 'control: and the head window starts there');
      await fx.close();
    });
  }

  it('reads a <thinking> preamble as a chunk does, and the whole-wrapper option too', async () => {
    const fx = await withHead('thinking');
    fx.state.respond = () => answer('end_turn', [text('<thinking>Hm.</thinking>\nA bridge.')]);
    assert.equal((await quietly(() => fx.manager.generateTransitionSummary())).result, 'A bridge.');
    fx.strategy.set({ recoverLiteralThinkingWrappedCompression: true });
    fx.state.respond = () => answer('end_turn', [text('<thinking>A wrapped bridge.</thinking>')]);
    assert.equal((await quietly(() => fx.manager.generateTransitionSummary())).result, 'A wrapped bridge.');
    await fx.close();
  });

  it('lists only summaries that are not merged yet, a carried one included', async () => {
    const fx = await Fixture.grown('frontier', {}, undefined, 44);
    const l1s = fx.inOrder(1);
    assert.ok(l1s.length >= 8, `premise: enough L1s (${l1s.length})`);
    for (let i = 0; i < 8; i += 2) await fx.merge(2, l1s.slice(i, i + 2));
    const l2s = fx.inOrder(2);
    const asks = async () => {
      await quietly(() => fx.manager.generateTransitionSummary());
      return fx.sent.at(-1)!;
    };
    await fx.merge(3, l2s.slice(2));
    const [l3] = fx.inOrder(3);
    const merged = await asks();
    assertCarried(merged, [...l2s.slice(0, 2), l3!], 'the request');
    for (const s of l2s.slice(2)) assert.ok(!merged.text.includes(first(s)), `it leaves out ${s.id}, which the L3 holds`);

    // An entry that carries a summary up a level is its parent, but repeats its text.
    fx.strategy.carryUp(l2s[1]!);
    const carried = await asks();
    assertCarried(carried, [...l2s.slice(0, 2), l3!], 'the request after the carry');
    assert.equal(carried.text.split(first(l2s[1]!)).length, 2, 'the carried text is there once');
    await fx.close();
  });

  it('asks nothing and stores nothing where there is nothing to summarize', async () => {
    const empty = await Fixture.open(join(dir, 'empty'));
    const l1sOnly = await Fixture.grown('l1s-only');
    assert.ok(l1sOnly.inOrder(1).length > 0, 'premise: L1s alone');
    const textless = await Fixture.open(join(dir, 'textless'), { headWindowTokens: 1000 });
    textless.add(2, () => [{ type: 'tool_result', toolUseId: 't', content: 'zz' } as ContentBlock]);
    for (const fx of [empty, l1sOnly, textless]) {
      const asked = fx.sent.length;
      const before = standing(fx);
      await quietly(() => assert.rejects(fx.manager.resetHeadWindow(), /^Error: No transition summary was written: there is nothing to summarize/));
      assert.equal(fx.sent.length, asked, 'no call was made');
      assert.deepEqual(standing(fx), before);
      await fx.close();
    }
  });

  it('leaves messages without text out of the head text, so they spend none of its room', async () => {
    const fx = await Fixture.open(join(dir, 'textless-run'), { headWindowTokens: 1_000_000 });
    fx.add(810, () => [{ type: 'tool_result', toolUseId: 't', content: 'zz' } as ContentBlock]);
    fx.manager.addMessage('User', [text('DECISION')]);
    await quietly(() => fx.manager.generateTransitionSummary());
    const sent = fx.sent.at(-1)!.text;
    assert.ok(sent.includes('User: DECISION'));
    assert.ok(!sent.includes('Claude: '), 'no bare names');
    await fx.close();
  });

  it('sends the start of a first message too long for the head text, not an empty context', async () => {
    const fx = await Fixture.open(join(dir, 'long-first'), { headWindowTokens: 10_000 });
    fx.manager.addMessage('User', [text(`OPENING ${'x'.repeat(9000)} ENDING`)]);
    await quietly(() => fx.manager.generateTransitionSummary());
    const sent = fx.sent.at(-1)!.text;
    assert.ok(sent.includes('User: OPENING xxx') && sent.includes('[...truncated...]'));
    assert.ok(!sent.includes('ENDING'), 'the cap still holds');
    await fx.close();
  });

  it('judges whether the record is inherited by the messages it shows, not by one cut from the head text', async () => {
    const fx = await Fixture.open(join(dir, 'inherited-cut'), { headWindowTokens: 10_000, witnessedIdentityReminder: 'WITNESSED-REMINDER' });
    fx.add(1, () => [text(`inherited-start ${'of the log '.repeat(400)}`)]);
    fx.add(1, () => [text(`lived-start ${'of our work '.repeat(500)}`)]);
    fx.strategy.set({ witnessedBeforeSequence: fx.ctx.messageStore.getAll()[1]!.sequence });
    await quietly(() => fx.manager.generateTransitionSummary());
    const sent = fx.sent.at(-1)!.text;
    assert.ok(sent.includes('inherited-start') && !sent.includes('lived-start'), 'premise: only the inherited message fits');
    assert.ok(/predates your own first turn.*WITNESSED-REMINDER"}$/.test(sent));
    await fx.close();
  });

  it('refuses a blank transition text, given by the host or by another strategy', async () => {
    class Blank extends PassthroughStrategy {
      resets = 0;
      resetHeadWindow(): void { this.resets++; }
      async generateTransitionSummary(): Promise<string> { return ''; }
    }
    const strategy = new Blank();
    const manager = await ContextManager.open({ path: join(dir, 'blank'), strategy });
    for (const given of [undefined, '', ' \n']) {
      await assert.rejects(manager.resetHeadWindow(given), /transition text is empty\. Nothing was stored and the head window wasn't reset$/);
    }
    assert.deepEqual([manager.getAllMessages().length, strategy.resets], [0, 0]);
    manager.close();
  });
});
