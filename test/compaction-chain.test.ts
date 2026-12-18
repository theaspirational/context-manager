import { describe, it } from 'node:test';
import assert from 'node:assert';
import { contextLengthError, serverError, type ContentBlock, type NormalizedRequest } from '@animalabs/membrane';
import {
  COMPACTION_DROPPED_MARKER,
  CompactionAborted,
  buildDeterministicSummary,
  checkCompactionInstructions,
  compactTranscript,
  type CompactionChainMessage,
} from '../src/index.js';

type Reply = string | Error | { text?: string; stopReason?: string; toolUse?: boolean };

function fakeMembrane(handler: (req: NormalizedRequest, n: number, signal?: AbortSignal) => Reply | Promise<Reply>) {
  const calls: NormalizedRequest[] = [];
  const membrane = {
    complete: async (req: NormalizedRequest, opts?: { signal?: AbortSignal }) => {
      calls.push(req);
      const reply = await handler(req, calls.length, opts?.signal);
      if (reply instanceof Error) throw reply;
      const r = typeof reply === 'string' ? { text: reply } : reply;
      const content: ContentBlock[] = [];
      if (r.text !== undefined) content.push({ type: 'text', text: r.text });
      if (r.toolUse) content.push({ type: 'tool_use', id: 'x', name: 'bash', input: {} });
      return { content, stopReason: r.stopReason ?? 'end_turn', toolCalls: [], toolResults: [], rawAssistantText: r.text ?? '' };
    },
  };
  return { calls, membrane: membrane as never };
}

const text = (participant: string, body: string): CompactionChainMessage => ({ participant, content: [{ type: 'text', text: body }] });

function transcript(turns: number, size = 200): CompactionChainMessage[] {
  const out: CompactionChainMessage[] = [];
  for (let i = 0; i < turns; i++) {
    out.push(text('User', `request ${i} ${'u'.repeat(size)}`));
    out.push({
      participant: 'Claude',
      content: [
        { type: 'text', text: `working on ${i}` },
        { type: 'tool_use', id: `t${i}`, name: 'read_file', input: { path: `src/file-${i}.ts` } },
      ],
    });
    out.push({ participant: 'User', content: [{ type: 'tool_result', toolUseId: `t${i}`, content: `contents ${i} ${'r'.repeat(size)}` }] });
    out.push(text('Claude', `done with ${i}`));
  }
  return out;
}

describe('compactTranscript', () => {
  it('summarizes with the model in one call when the input fits', async () => {
    const fake = fakeMembrane(() => '## Goal\nship it');
    const result = await compactTranscript(transcript(3), undefined, {
      membrane: fake.membrane, model: 'm', summarizerContextTokens: 50_000,
    });
    assert.deepStrictEqual(
      { summary: result.summary, method: result.method, model: result.model, chunks: result.chunks, level: result.level },
      { summary: '## Goal\nship it', method: 'summarized', model: 'm', chunks: 1, level: 0 },
    );
    assert.strictEqual(fake.calls.length, 1);
    const prompt = (fake.calls[0]!.messages[0]!.content[0] as { text: string }).text;
    assert.match(prompt, /request 0/);
    assert.match(prompt, /\[tool call read_file\]/);
  });

  it('folds the previous summary in with the update prompt', async () => {
    const fake = fakeMembrane(() => 'updated');
    await compactTranscript(transcript(1), 'the old summary', { membrane: fake.membrane, model: 'm', summarizerContextTokens: 50_000 });
    const prompt = (fake.calls[0]!.messages[0]!.content[0] as { text: string }).text;
    assert.match(prompt, /<previous-summary>\nthe old summary\n<\/previous-summary>/);
  });

  it('chunks a span too large for one call, each chunk updating the running summary', async () => {
    const fake = fakeMembrane((_req, n) => `summary ${n}`);
    const result = await compactTranscript(transcript(20, 1500), undefined, {
      membrane: fake.membrane, model: 'm', summarizerContextTokens: 3000, summaryMaxTokens: 200,
    });
    assert.strictEqual(result.method, 'chunked');
    assert.ok((result.chunks ?? 0) > 1);
    assert.strictEqual(result.summary, `summary ${fake.calls.length}`);
  });

  it('shrinks after a context-length rejection', async () => {
    const fake = fakeMembrane((_req, n) => (n === 1 ? contextLengthError('too long') : 'fits now'));
    const warnings: string[] = [];
    const result = await compactTranscript(transcript(4), undefined, {
      membrane: fake.membrane, model: 'm', summarizerContextTokens: 50_000, warn: (m) => warnings.push(m),
    });
    assert.strictEqual(result.summary, 'fits now');
    assert.strictEqual(fake.calls.length, 2);
    assert.ok(warnings.some((w) => /shrinking/.test(w)));
  });

  it('summarizes in one call with largeWindowModel when the span fits only its window, with no chunks', async () => {
    const fake = fakeMembrane((req) => `from ${req.config.model}`);
    const result = await compactTranscript(transcript(20, 1500), undefined, {
      membrane: fake.membrane, model: 'small', largeWindowModel: 'big', summaryMaxTokens: 200,
      summarizerContextTokens: (m) => (m === 'big' ? 200_000 : 3000),
    });
    assert.deepStrictEqual(
      { summary: result.summary, method: result.method, model: result.model, chunks: result.chunks, level: result.level },
      { summary: 'from big', method: 'summarized', model: 'big', chunks: 1, level: 0 },
    );
    assert.deepStrictEqual(fake.calls.map((c) => c.config.model), ['big']);
  });

  it('goes to largeWindowModel first when it needs less reduction than model', async () => {
    const fake = fakeMembrane((req) => `from ${req.config.model}`);
    // Fits 'small' only with the tool results clipped or left out; fits 'big' whole.
    const result = await compactTranscript(transcript(4, 4000), undefined, {
      membrane: fake.membrane, model: 'small', largeWindowModel: 'big', summaryMaxTokens: 200, toolResultClipChars: 200,
      summarizerContextTokens: (m) => (m === 'big' ? 200_000 : 6000),
    });
    assert.deepStrictEqual([result.model, result.level, fake.calls.length], ['big', 0, 1]);
  });

  it('keeps model when both fit the span whole', async () => {
    const fake = fakeMembrane((req) => `from ${req.config.model}`);
    const result = await compactTranscript(transcript(2), undefined, {
      membrane: fake.membrane, model: 'small', largeWindowModel: 'big',
      summarizerContextTokens: (m) => (m === 'big' ? 200_000 : 50_000),
    });
    assert.deepStrictEqual([result.model, fake.calls.length], ['small', 1]);
  });

  it('tries largeWindowModel after model rejects every shrunken request', async () => {
    const fake = fakeMembrane((req) => (req.config.model === 'small' ? contextLengthError('too long') : 'from big'));
    const result = await compactTranscript(transcript(4), undefined, {
      membrane: fake.membrane, model: 'small', largeWindowModel: 'big',
      summarizerContextTokens: (m) => (m === 'big' ? 200_000 : 50_000),
    });
    assert.deepStrictEqual([result.summary, result.model, result.method], ['from big', 'big', 'summarized']);
    assert.ok(fake.calls.filter((c) => c.config.model === 'small').length >= 2, 'small was asked again smaller first');
  });

  it('chunks with the larger window only when neither fits, each chunk folded into the summary of the ones before', async () => {
    const fake = fakeMembrane((req, n) => `summary ${n} by ${req.config.model}`);
    const result = await compactTranscript(transcript(20, 1500), undefined, {
      membrane: fake.membrane, model: 'small', largeWindowModel: 'big', summaryMaxTokens: 200,
      summarizerContextTokens: (m) => (m === 'big' ? 6000 : 3000),
    });
    assert.strictEqual(result.method, 'chunked');
    assert.strictEqual(result.model, 'big');
    assert.ok(fake.calls.every((c) => c.config.model === 'big'));
    assert.ok(fake.calls.length > 1);
    for (let k = 1; k < fake.calls.length; k++) {
      const prompt = (fake.calls[k]!.messages[0]!.content[0] as { text: string }).text;
      assert.ok(prompt.includes(`<previous-summary>\nsummary ${k} by big\n</previous-summary>`), `chunk ${k + 1} carries the summary so far`);
      // Each chunk starts at a user request: no cut inside an exchange.
      assert.match(prompt, /<transcript>\n(\[\d+ older exchanges omitted\]\n\n)?\[User\]: request \d+/);
    }
    assert.strictEqual(result.summary, `summary ${fake.calls.length} by big`);
  });

  it('tries the fallback model once after another failure', async () => {
    const fake = fakeMembrane((req) => (req.config.model === 'primary' ? serverError('down') : 'from fallback'));
    const result = await compactTranscript(transcript(2), undefined, {
      membrane: fake.membrane, model: 'primary', fallbackModel: 'backup', summarizerContextTokens: 50_000,
    });
    assert.deepStrictEqual([result.summary, result.model], ['from fallback', 'backup']);
  });

  it('builds a summary without a model when every model attempt fails', async () => {
    const fake = fakeMembrane(() => ({ text: '', stopReason: 'refusal' }));
    const result = await compactTranscript(transcript(2), undefined, {
      membrane: fake.membrane, model: 'm', summarizerContextTokens: 50_000,
    });
    assert.strictEqual(result.method, 'deterministic');
    assert.strictEqual(result.model, null);
    assert.match(result.summary, /Files touched: src\/file-0\.ts, src\/file-1\.ts/);
  });

  it('goes straight to the summary without a model when no model is given', async () => {
    const result = await compactTranscript(transcript(2), undefined);
    assert.strictEqual(result.method, 'deterministic');
  });

  it('uses the deterministicSummary hook in place of the built-in one', async () => {
    const seen: number[] = [];
    const result = await compactTranscript(transcript(2), 'prev', {
      deterministicSummary: (span, previous) => {
        seen.push(span.length);
        return `ledger of ${span.length} after ${previous}`;
      },
    });
    assert.deepStrictEqual([result.method, result.summary, seen], ['deterministic', 'ledger of 8 after prev', [8]]);
  });

  it('drops the span with a marker when the hook fails or the fallback is off', async () => {
    const failing = await compactTranscript(transcript(1), 'prev', {
      deterministicSummary: () => {
        throw new Error('broken');
      },
    });
    assert.deepStrictEqual([failing.method, failing.summary], ['dropped', `prev\n\n${COMPACTION_DROPPED_MARKER}`]);
    const off = await compactTranscript(transcript(1), undefined, { deterministicFallback: false });
    assert.deepStrictEqual([off.method, off.summary], ['dropped', COMPACTION_DROPPED_MARKER]);
  });

  it('throws CompactionAborted when the signal is aborted during a call', async () => {
    const controller = new AbortController();
    const fake = fakeMembrane(async () => {
      controller.abort();
      return 'too late';
    });
    await assert.rejects(
      compactTranscript(transcript(1), undefined, { membrane: fake.membrane, model: 'm', summarizerContextTokens: 50_000, signal: controller.signal }),
      CompactionAborted,
    );
  });

  it('skips the model path when the summarizer window is unknown', async () => {
    const fake = fakeMembrane(() => 'unused');
    const result = await compactTranscript(transcript(1), undefined, { membrane: fake.membrane, model: 'no-such-model-anywhere' });
    assert.strictEqual(result.method, 'deterministic');
    assert.strictEqual(fake.calls.length, 0);
  });
});

describe('buildDeterministicSummary', () => {
  it('stays under its cap and redacts secrets', () => {
    const span = [...transcript(30, 400), text('User', 'my api_key=supersecretvalue123 please')];
    const summary = buildDeterministicSummary(span, undefined, { maxChars: 3000 });
    assert.ok(summary.length <= 3000, `length ${summary.length}`);
    assert.ok(!summary.includes('supersecretvalue123'));
  });
});

describe('checkCompactionInstructions', () => {
  it('names the owner in its error', () => {
    assert.throws(() => checkCompactionInstructions({ summary: 'no placeholder' }, 'MyCaller'), /MyCaller: instructions.summary/);
  });
});
