import { it } from 'node:test';
import assert from 'node:assert/strict';
import { validateCompressionInstructions } from '../src/index.js';
import { compressionInstruction } from '../src/compression-instructions.js';
import type { CompressionInstructions, SummaryLevel, SummaryEntry } from '../src/index.js';
import type { NormalizedRequest } from '@animalabs/membrane';
import { KnowledgeProbe, Probe, run, custom, instruction, texts } from './compression-instructions-harness.js';
import { Fixture, Knowledge, answer, assertCarried, assertLeftOut } from './fixtures/merge-quarantine-fixture.js';

const text = (value: string) => ({ type: 'text' as const, text: value });

for (const mode of ['chunk', 'reading', 'split', 'readingSplit', 'merge', 'readingMerge', 'fallback', 'readingFallback', 'transition'] as const) {
  for (const pin of ['own', 'mixed', 'inherited'] as const) {
    it(`${mode}/${pin}: omitted and DEFAULT requests are byte-identical`, async () => {
      assert.deepEqual(await run(mode, pin), await run(mode, pin, { preset: 'default' }));
    });
  }
}

for (const mode of ['chunk', 'reading', 'split', 'readingSplit', 'merge', 'readingMerge', 'fallback', 'readingFallback', 'transition'] as const) {
  for (const pin of ['own', 'mixed', 'inherited'] as const) {
    it(`${mode}/${pin}: template-only instructions reach the actual request, not the stored data`, async () => {
      const calls = await run(mode, pin, custom);
      for (const [index, request] of calls.entries()) {
        const s = instruction(request);
        const shown = mode.toLowerCase().includes('fallback') && index === 1 ? 1 : 0;
        if (mode === 'transition') assert.match(s, /^CUSTOM TRANSITION 1500\n/);
        else if (mode === 'readingMerge' || (mode === 'readingFallback' && index === 0)) {
          assert.match(s, new RegExp(`^CUSTOM RMERGE ${shown} 2 \\d+ \\d+$`));
        } else if (mode === 'merge' || mode === 'fallback' || mode === 'readingFallback') {
          assert.match(s, new RegExp(`^CUSTOM ${pin === 'inherited' ? 'WMERGE' : 'MERGE'} ${shown} 2 \\d+$`));
        } else if (mode === 'reading' || (mode === 'readingSplit' && index < 2)) {
          // Canonical/source-only calls use reading; all split attempts use chunk hooks.
          assert.match(s, /^CUSTOM READ \d+ \d+$/);
        } else assert.match(s, pin === 'inherited' ? /^CUSTOM WITNESS \d+$/ : /^CUSTOM CHUNK \d+$/);
        if (mode === 'split' || mode === 'readingSplit' || mode === 'chunk' || mode === 'reading') {
          assert.ok(texts(request).includes('CUSTOM OPEN'));
        }
      }
    });
  }
}

it('every custom slot substitutes typed values; transition data and participant are nonrecursive', async () => {
  const config: CompressionInstructions = {
    participant: 'Participant {targetTokens} $&',
    templates: {
      opening: 'OPEN {participant}', chunk: 'CHUNK {participant} {targetTokens} {targetTokens}',
      witnessedChunk: 'WITNESS {targetTokens}', readingChunk: 'READ {totalTokens} {targetTokens}',
      merge: 'MERGE {sourceLevelShown} {targetLevel} {targetTokens}',
      witnessedMerge: 'WMERGE {sourceLevelShown} {targetLevel} {targetTokens}',
      readingMerge: 'RMERGE {sourceLevelShown} {targetLevel} {totalTokens} {targetTokens}',
      transition: 'TRANSITION {targetTokens}\nDATA {context}\nEND',
    },
  };
  const chunk = (await run('chunk', 'own', config))[0]!;
  assert.match(instruction(chunk), /^CHUNK Participant \{targetTokens\} \$& (\d+) \1$/);
  assert.ok(texts(chunk).includes('OPEN Participant {targetTokens} $&'));
  assert.match(instruction((await run('chunk', 'inherited', config))[0]!), /^WITNESS \d+$/);
  assert.match(instruction((await run('reading', 'inherited', config))[0]!), /^READ \d+ \d+$/);
  for (const mode of ['merge', 'fallback'] as const) {
    const shown = mode === 'merge' ? 0 : 1;
    assert.match(instruction((await run(mode, 'mixed', config)).at(-1)!), new RegExp(`^MERGE ${shown} 2 \\d+$`));
    assert.match(instruction((await run(mode, 'inherited', config)).at(-1)!), new RegExp(`^WMERGE ${shown} 2 \\d+$`));
  }
  for (const mode of ['readingMerge', 'readingFallback'] as const) {
    assert.match(instruction((await run(mode, 'inherited', config)).at(-1)!), mode === 'readingMerge' ? /^RMERGE 0 2 \d+ \d+$/ : /^WMERGE 1 2 \d+$/);
  }
  const transition = instruction((await run('transition', 'own', config))[0]!);
  assert.match(transition, /^TRANSITION 1500\nDATA /);
  assert.match(transition, /raw-0 \{participant\} \{targetTokens\} \$&/);
  assert.ok(transition.endsWith('\nEND'));
});

it('invalid configuration fails synchronously with exact value-free diagnostics before any provider call', () => {
  const cases: [unknown, string][] = [
    ...[null, [], 'secret'].map(value => [value, 'configuration: expected object'] as [unknown, string]),
    ...['unregistered-preset', 'DEFAULT', 1, null].map(preset => [{ preset }, 'preset: unsupported preset'] as [unknown, string]),
    ...['', 1, null].map(participant => [{ participant }, 'participant: expected nonblank string'] as [unknown, string]),
    [{ typo: 'secret' }, 'configuration: unknown key'],
    [{ templates: {} }, 'templates: expected nonempty object'],
    [{ templates: [] }, 'templates: expected nonempty object'],
    [{ templates: { typo: 'secret' } }, 'templates: unknown key'],
    ...['', '  ', 42, null, {}, [], () => 'secret'].map(chunk => [{ templates: { chunk } }, 'templates.chunk: expected nonblank string'] as [unknown, string]),
    ...['{', '}', '{{participant}}'].map(chunk => [{ templates: { chunk } }, 'templates.chunk: malformed braces'] as [unknown, string]),
    ...['{targetToken}', '{unknown}', '{totalTokens}'].map(chunk => [{ templates: { chunk } }, 'templates.chunk: unsupported placeholder'] as [unknown, string]),
    [{ templates: { chunk: '{participant}' } }, 'participant: participant required'],
    [{ templates: { transition: 'no data' } }, 'templates.transition: context must appear once'],
    [{ templates: { transition: '{context}{context}' } }, 'templates.transition: context must appear once'],
    [{ templates: { opening: '{targetTokens}' } }, 'templates.opening: unsupported placeholder'],
  ];
  for (const [value, suffix] of cases) {
    for (const validate of [() => validateCompressionInstructions(value), () => new Probe({ compressionInstructions: value as never })]) {
      assert.throws(validate, { name: 'TypeError', message: `Invalid compressionInstructions configuration: ${suffix}` });
    }
  }
  validateCompressionInstructions(JSON.parse(JSON.stringify(custom)));
  assert.throws(() => new Probe({ witnessedInstruction: 'old', compressionInstructions: { templates: { witnessedChunk: 'new' } } }), { name: 'TypeError', message: 'Conflicting witnessed instruction configuration' });
});

it('an empty witnessedInstruction is ignored, so witnessedChunk applies without a conflict', async () => {
  const config = { templates: { witnessedChunk: 'EMPTY-LEGACY WITNESS {targetTokens}' } };
  assert.doesNotThrow(() => new Probe({ witnessedInstruction: '', compressionInstructions: config }));
  const [request] = await run('chunk', 'inherited', config, { witnessedInstruction: '' });
  assert.match(instruction(request!), /^EMPTY-LEGACY WITNESS \d+/);
});

it('existing hooks and reminders keep their precedence', async () => {
  class Custom extends Probe {
    protected override getCompressionInstruction() { return 'SUBCLASS'; }
    protected override getReadingChunkInstruction() { return 'READ-SUBCLASS'; }
    protected override getMergeInstruction() { return 'MERGE-SUBCLASS'; }
    protected override getReadingMergeInstruction() { return 'READ-MERGE-SUBCLASS'; }
    protected override getSourceMergeInstruction() { return 'SOURCE-SUBCLASS'; }
  }
  for (const [mode, expected] of [['chunk', 'SUBCLASS'], ['reading', 'READ-SUBCLASS'], ['merge', 'MERGE-SUBCLASS'],
    ['readingMerge', 'READ-MERGE-SUBCLASS'], ['fallback', 'SOURCE-SUBCLASS']] as const) {
    const calls = await run(mode, 'own', custom, { identityReminder: 'REMINDER' }, Custom);
    assert.equal(instruction(calls.at(-1)!), `${expected}\n\nREMINDER`);
  }
  const calls = await run('chunk', 'inherited', { templates: { chunk: 'UNUSED CUSTOM CHUNK' } }, { witnessedInstruction: 'EXISTING {targetTokens}', witnessedIdentityReminder: 'WITNESS-REMINDER' });
  assert.match(instruction(calls[0]!), /^EXISTING \d+\n\nWITNESS-REMINDER$/);
});


it('templates alone need no preset; partial overrides leave every other phase at DEFAULT', async () => {
  const config: CompressionInstructions = { templates: { chunk: 'ONLY CHUNK {targetTokens}' } };
  assert.match(instruction((await run('chunk', 'own', config))[0]!), /^ONLY CHUNK \d+$/);
  for (const [mode, pin] of [['chunk', 'inherited'], ['reading', 'own'], ['merge', 'own'],
    ['fallback', 'inherited'], ['readingFallback', 'own'], ['transition', 'own']] as const) {
    assert.deepEqual(await run(mode, pin, config), await run(mode, pin));
  }
  const pieces = await run('readingSplit', 'mixed', config);
  for (const r of pieces.slice(-4)) assert.match(instruction(r), /^ONLY CHUNK \d+$/);
});

it('constructor snapshots templates; later caller edits cannot reach request hooks', () => {
  class Expose extends Probe {
    opening() { return this.getCompressionOpening(); }
  }
  const config: CompressionInstructions = { templates: { opening: 'checked text' } };
  const strategy = new Expose({ compressionInstructions: config });
  config.templates!.opening = '{unsupported}';
  assert.equal(strategy.opening(), 'checked text');
});

it('empty settings and an unused explicit participant do not select new wording', async () => {
  for (const config of [{}, { participant: 'Explicit actor' }, { preset: 'default', participant: 'Explicit actor' }] as CompressionInstructions[]) {
    assert.deepEqual(await run('chunk', 'own', config), await run('chunk', 'own'));
  }
});

it('only the registered default preset is accepted, including with complete templates', () => {
  validateCompressionInstructions({ preset: 'default' });
  validateCompressionInstructions({ ...custom, preset: 'default' });
  for (const preset of ['unregistered-preset', 'DEFAULT', '', '__proto__', 'constructor']) {
    for (const config of [{ preset }, { ...custom, preset, participant: 'Explicit actor' }]) {
      assert.throws(() => validateCompressionInstructions(config), {
        name: 'TypeError', message: 'Invalid compressionInstructions configuration: preset: unsupported preset',
      });
      assert.throws(() => new Probe({ compressionInstructions: config as never }), {
        name: 'TypeError', message: 'Invalid compressionInstructions configuration: preset: unsupported preset',
      });
    }
  }
});

it('participant is explicit and required only by custom placeholders, never inferred from summary ownership', () => {
  for (const slot of ['opening', 'chunk', 'witnessedChunk', 'readingChunk', 'merge', 'witnessedMerge', 'readingMerge', 'transition'] as const) {
    const template = slot === 'transition' ? '{participant} {context}' : '{participant}';
    assert.throws(() => new Probe({ summaryParticipant: 'Not an implicit actor',
      compressionInstructions: { templates: { [slot]: template } } }), {
      name: 'TypeError', message: 'Invalid compressionInstructions configuration: participant: participant required',
    });
    validateCompressionInstructions({ participant: 'Explicit actor', templates: { [slot]: template } });
  }
});

it('explicit default still permits custom overrides', async () => {
  assert.deepEqual(await run('chunk', 'own', { ...custom, preset: 'default' }), await run('chunk', 'own', custom));
});

for (const pin of ['own', 'mixed', 'inherited'] as const) {
  it(`reading retry/${pin}: partial merge settings ignore reading mode and preserve witnessed voice`, async () => {
    const config: CompressionInstructions = { templates: {
      merge: 'RETRY MERGE {sourceLevelShown}', witnessedMerge: 'RETRY WITNESS {sourceLevelShown}',
    } };
    const calls = await run('readingFallback', pin, config);
    assert.ok(!instruction(calls[0]!).startsWith('RETRY'));
    assert.equal(instruction(calls[1]!), `RETRY ${pin === 'inherited' ? 'WITNESS' : 'MERGE'} 1`);
  });
}

it('ordinary merge-only overrides do not own the separate source-level retry hook', async () => {
  class MergeOnly extends Probe {
    protected override getMergeInstruction() { return 'ORDINARY SUBCLASS'; }
  }
  for (const pin of ['own', 'inherited'] as const) {
    const defaults = await run('fallback', pin);
    const calls = await run('fallback', pin, undefined, {}, MergeOnly);
    assert.equal(instruction(calls[0]!), 'ORDINARY SUBCLASS');
    assert.equal(instruction(calls[1]!), instruction(defaults[1]!));
    const selected = await run('fallback', pin, custom, {}, MergeOnly);
    assert.equal(instruction(selected[0]!), 'ORDINARY SUBCLASS');
    assert.match(instruction(selected[1]!), pin === 'inherited' ? /^CUSTOM WMERGE 1 2 / : /^CUSTOM MERGE 1 2 /);
  }
});

for (const mode of ['fallback', 'readingFallback'] as const) {
  for (const pin of ['own', 'inherited'] as const) {
    it(`${mode}/${pin}: L3 retry shows L2 sources`, async () => {
      const calls = await run(mode, pin, custom, {}, Probe, 3);
      assert.match(instruction(calls[1]!), pin === 'inherited' ? /^CUSTOM WMERGE 2 3 / : /^CUSTOM MERGE 2 3 /);
    });
  }
}

it('validation diagnostics identify only allowlisted paths and reasons, never supplied data', () => {
  for (const [value, suffix] of [
    [{ privateKey: 'PRIVATE PAYLOAD' }, 'configuration: unknown key'],
    [{ preset: 'PRIVATE PAYLOAD' }, 'preset: unsupported preset'],
    [{ participant: ' ', templates: { chunk: 'PRIVATE PAYLOAD' } }, 'participant: expected nonblank string'],
    [{ templates: { privateKey: 'PRIVATE PAYLOAD' } }, 'templates: unknown key'],
    [{ templates: { chunk: 'PRIVATE PAYLOAD {privateKey}' } }, 'templates.chunk: unsupported placeholder'],
    [{ templates: { chunk: 'PRIVATE PAYLOAD {' } }, 'templates.chunk: malformed braces'],
    [{ templates: { transition: 'PRIVATE PAYLOAD' } }, 'templates.transition: context must appear once'],
    [{ templates: { chunk: '{participant}' } }, 'participant: participant required'],
  ] as const) {
    for (const validate of [() => validateCompressionInstructions(value), () => new Probe({ compressionInstructions: value as never })]) {
      assert.throws(validate, { name: 'TypeError', message: `Invalid compressionInstructions configuration: ${suffix}` });
    }
  }
});

it('rendering ignores inherited slots and the stored clone is validated after getters run', () => {
  const templates = Object.create({ opening: 'INHERITED' });
  assert.equal(compressionInstruction({ templates }, 'opening', {}), undefined);
  let reads = 0;
  const config = { templates: { get opening() { return ++reads === 1 ? 'valid' : '{unknown}'; } } };
  assert.throws(() => new Probe({ compressionInstructions: config }), {
    name: 'TypeError', message: 'Invalid compressionInstructions configuration: templates.opening: unsupported placeholder',
  });
  class Expose extends Probe { opening() { return this.getCompressionOpening(); } }
  let snapshotReads = 0;
  const changing = { templates: { get opening() { return ++snapshotReads <= 2 ? 'validated snapshot' : '{unknown}'; } } };
  const snapshot = new Expose({ compressionInstructions: changing });
  assert.equal(snapshot.opening(), 'validated snapshot');
  assert.equal(snapshotReads, 2, 'one caller validation, one clone; validate the stored clone without reading getters again');
});

it('a recall-shaped custom opening does not split consecutive source turns', async () => {
  class SameSpeaker extends Probe {
    override compress(chunk: Parameters<Probe['compress']>[0], ctx: Parameters<Probe['compress']>[1]) {
      return super.compress({ ...chunk, messages: chunk.messages.map(m => ({ ...m, participant: 'Participant' })) }, ctx);
    }
  }
  for (const mode of ['chunk', 'split'] as const) {
    const baseline = await run(mode, 'own', undefined, {}, SameSpeaker);
    const opening = '[CM] Recall memory example.';
    const calls = await run(mode, 'own', { templates: { opening } }, {}, SameSpeaker);
    assert.equal(calls.length, baseline.length);
    for (const [i, request] of calls.entries()) {
      assert.ok(!texts(request).includes('[CM] The conversation resumes.'));
      const originalOpening = baseline[i]!.messages.find(m => m.participant === 'Context Manager')!.content;
      const restored = structuredClone(request);
      restored.messages.find(m => m.participant === 'Context Manager')!.content = originalOpening;
      assert.deepEqual(restored, baseline[i], 'only the opening changes; source turns still collapse identically');
    }
  }
});

it('with the built-in opening a recall-shaped source turn keeps its resume separator', async () => {
  // A raw Context Manager source turn shaped like a recall header, then two
  // turns of one participant. The built-in opening keeps main's handling of
  // it (a resume turn after the first); a custom opening bounds headers to
  // the prefix, so there the two turns collapse.
  class RecallShapedSource extends Probe {
    override compress(chunk: Parameters<Probe['compress']>[0], ctx: Parameters<Probe['compress']>[1]) {
      const [a, b, c, d] = chunk.messages;
      return super.compress({ ...chunk, messages: [
        a!, { ...b!, participant: 'Context Manager', content: [text('[CM] Recall memory raw-shaped.')] },
        { ...c!, participant: 'Participant' }, { ...d!, participant: 'Participant' },
      ] }, ctx);
    }
  }
  const resumes = (r: NormalizedRequest) => texts(r).filter(t => t === '[CM] The conversation resumes.').length;
  for (const config of [undefined, {}, { preset: 'default' as const }]) {
    const [request] = await run('chunk', 'own', config, {}, RecallShapedSource);
    assert.equal(resumes(request!), 1, 'default request keeps the separator main inserts');
  }
  const [customRequest] = await run('chunk', 'own', { templates: { opening: 'CUSTOM OPEN' } }, {}, RecallShapedSource);
  assert.equal(resumes(customRequest!), 0, 'custom opening: headers are read only before it');
});

it('source-retry subclasses receive only level, sources and target tokens, including reading retries', async () => {
  const received: unknown[][] = [];
  class SourceArgs extends Probe {
    protected override getSourceMergeInstruction(targetLevel: SummaryLevel, sources: SummaryEntry[], targetTokens: number) {
      received.push(Array.from(arguments));
      return super.getSourceMergeInstruction(targetLevel, sources, targetTokens);
    }
  }
  for (const mode of ['fallback', 'readingFallback'] as const) {
    const calls = await run(mode, 'mixed', undefined, {}, SourceArgs);
    assert.equal(received.at(-1)!.length, 3);
    assert.equal(received.at(-1)![0], 2);
    assert.equal((received.at(-1)![1] as unknown[]).length, 2);
    assert.equal(typeof received.at(-1)![2], 'number');
    assert.ok(calls.length === 2);
  }
});

const keepLeads = 'IMPORTANT: Preserve any items marked with [LEAD] — these are unresolved questions ' +
  'that must survive consolidation until explicitly resolved or dropped.';

it('KnowledgeStrategy asks to keep [LEAD] items in a merge retried after a refusal, after the text every strategy sends', async () => {
  // With a limit of 2 the retry is the last attempt. This store has no earlier history to send with either.
  for (const mergeAttemptLimit of [5, 2]) {
    for (const pin of ['own', 'mixed', 'inherited'] as const) {
      for (const config of [undefined, custom]) {
        const [first, retry] = await run('fallback', pin, config, { mergeAttemptLimit }, KnowledgeProbe);
        assert.ok(instruction(first!).endsWith(keepLeads), 'first attempt');
        const [, base] = await run('fallback', pin, config, { mergeAttemptLimit });
        const attribution = '\n\nAttribution discipline:';
        const [wording, suffix] = instruction(base!).split(attribution);
        assert.equal(suffix !== undefined, mergeAttemptLimit === 2, 'premise: only the last attempt adds the attribution rule');
        assert.equal(instruction(retry!), `${wording} ${keepLeads}${suffix === undefined ? '' : attribution + suffix}`);
      }
    }
  }
});

it('KnowledgeStrategy asks to keep [LEAD] items in a retry sent with earlier history and in the last one, sent without', async () => {
  const fx = await Fixture.grown('leads-history', { mergeAttemptLimit: 3 }, Knowledge);
  const [earlier, ...sources] = fx.inOrder(1).slice(0, 3);
  const before = fx.sent.length;
  fx.state.respond = () => fx.sent.length - before <= 2 ? answer('refusal') : undefined;
  await fx.merge(2, sources);
  await fx.ticks(2);
  const [, withHistory, alone] = fx.sent.slice(before);
  assertCarried(withHistory!, [earlier!, ...sources], 'the second attempt');
  assertLeftOut(fx, alone!, [earlier!], 'the last attempt');
  assertCarried(alone!, sources, 'the last attempt');
  for (const retry of [withHistory!, alone!]) assert.equal(retry.text.split(keepLeads).length - 1, 1);
  assert.equal(fx.inOrder(2).length, 1, 'the merge landed');
  await fx.close();
});

const inheritedRecord = "predates your own first turn: it is inherited context you carry — others' lived experience, witnessed through the log, not your own.";
const bothReminders = { identityReminder: 'LIVE-REMINDER', witnessedIdentityReminder: 'WITNESSED-REMINDER' };

for (const phase of ['research', 'synthesis', 'lesson', 'subagent'] as const) {
  it(`KnowledgeStrategy's ${phase} prompt says when its chunk is inherited, whole or split, and keeps [LEAD]`, async () => {
    class Phased extends KnowledgeProbe {
      override compress(...[chunk, ctx]: Parameters<KnowledgeProbe['compress']>) { return super.compress({ ...chunk, phaseType: phase }, ctx); }
    }
    for (const mode of ['chunk', 'split'] as const) {
      const wording = async (pin: 'own' | 'mixed' | 'inherited') =>
        (await run(mode, pin, undefined, bothReminders, Phased)).map(instruction);
      const own = await wording('own');
      assert.deepEqual(await wording('mixed'), own, 'a chunk that spans the pin takes the live prompt');
      const inherited = await wording('inherited');
      assert.equal(inherited.length, own.length);
      for (const [i, live] of own.entries()) {
        assert.ok(!live.includes(inheritedRecord) && live.endsWith('\n\nLIVE-REMINDER'));
        assert.ok(inherited[i]!.includes(inheritedRecord) && inherited[i]!.endsWith('\n\nWITNESSED-REMINDER'));
        assert.equal(inherited[i]!.slice(0, 40), live.slice(0, 40), 'the phase keeps its own questions');
        for (const said of [live, inherited[i]!]) assert.ok(said.includes('mark them with [LEAD].'));
      }
    }
  });
}

it('KnowledgeStrategy asks for a merge of inherited sources as a witness, not as its autobiography, and keeps [LEAD]', async () => {
  for (const pin of ['own', 'mixed', 'inherited'] as const) {
    const said = instruction((await run('merge', pin, undefined, bothReminders, KnowledgeProbe))[0]!);
    const inherited = pin === 'inherited';
    assert.ok(said.startsWith('Please consolidate these 2 L1 summaries (2 unknown)'));
    assert.equal(said.includes(inheritedRecord), inherited, pin);
    assert.equal(said.includes('this is your autobiography'), !inherited, pin);
    assert.ok(said.endsWith(`${keepLeads}\n\n${inherited ? 'WITNESSED' : 'LIVE'}-REMINDER`), pin);
  }
});

it('a transition request is a witness\'s only where all it shows is inherited, and ends with the matching reminder', async () => {
  const withL2 = (witnessed: boolean) => class extends Probe {
    override generateTransitionSummary(ctx: Parameters<Probe['generateTransitionSummary']>[0]) {
      const ids = ctx.messageStore.getAll().slice(0, 2).map((m) => m.id);
      this.seed({ id: 'L2-200', level: 2, content: 'an earlier stretch', tokens: 20, sourceLevel: 1, sourceIds: ['L1-100'],
        sourceRange: { first: ids[0]!, last: ids[1]! }, created: 1, ...(witnessed ? { witnessed: true } : {}) });
      return super.generateTransitionSummary(ctx);
    }
  };
  for (const [pin, Strategy, inherited, what] of [
    ['own', Probe, false, 'lived messages'], ['mixed', Probe, false, 'both kinds of messages'], ['inherited', Probe, true, 'inherited messages'],
    ['inherited', withL2(true), true, 'an inherited summary too'], ['inherited', withL2(false), false, 'a lived summary too'],
  ] as const) {
    const said = instruction((await run('transition', pin, undefined, bothReminders, Strategy))[0]!);
    assert.equal(said.includes('an earlier stretch'), Strategy !== Probe, what);
    assert.equal(said.includes(inheritedRecord), inherited, what);
    assert.ok(said.endsWith(`Write a concise transition summary.\n\n${inherited ? 'WITNESSED' : 'LIVE'}-REMINDER`), what);
  }
  const customized = instruction((await run('transition', 'inherited', custom, bothReminders))[0]!);
  assert.match(customized, /^CUSTOM TRANSITION 1500\n[^]*\n\nWITNESSED-REMINDER$/);
  assert.ok(!customized.includes(inheritedRecord), 'a template is sent as written');
});
