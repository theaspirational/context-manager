import { describe, it, after } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextLengthError, serverError, type ContentBlock, type NormalizedRequest } from '@animalabs/membrane';
import {
  COMPACTION_DROPPED_MARKER,
  CompactingStrategy,
  ContextManager,
  OverBudgetError,
  defaultTokenEstimator,
  type CompactingOptions,
} from '../src/index.js';

const dirs: string[] = [];
function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cm-compaction-'));
  dirs.push(dir);
  return join(dir, 'store');
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// usable 3800; with reserveTokens 600 the threshold is 3200.
const BUDGET = { maxTokens: 4000, reserveForResponse: 200 };
const BASE: CompactingOptions = {
  compressionModel: 'fake-summarizer',
  reserveTokens: 600,
  backgroundFraction: 1,
  keepRecentTokens: 800,
  summaryMaxTokens: 300,
  summarizerContextTokens: 20_000,
};

type Reply = string | Error | { text?: string; stopReason?: string; toolUse?: boolean };
type Handler = (req: NormalizedRequest, n: number) => Reply | Promise<Reply>;

function fakeMembrane(handler: Handler) {
  const calls: NormalizedRequest[] = [];
  const membrane = {
    complete: async (req: NormalizedRequest) => {
      calls.push(req);
      const reply = await handler(req, calls.length);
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

async function open(options: CompactingOptions, handler: Handler, path = freshPath()) {
  const strategy = new CompactingStrategy({ ...BASE, ...options });
  const fake = fakeMembrane(handler);
  const manager = await ContextManager.open({ path, strategy, membrane: fake.membrane });
  return { manager, strategy, calls: fake.calls, path };
}

const promptOf = (req: NormalizedRequest): string => (req.messages[0]!.content[0] as { text: string }).text;
const requestTokens = (req: NormalizedRequest): number => defaultTokenEstimator(req.system ?? '') + defaultTokenEstimator(promptOf(req));
const filler = (n: number) => 'lorem ipsum dolor sit amet '.repeat(Math.ceil(n / 27)).slice(0, n);

/** One coding turn: a request, a tool call, its result, and an answer. */
function addTurn(manager: ContextManager, i: number, resultChars = 20): void {
  manager.addMessage('User', [{ type: 'text', text: `request ${i}: ${filler(200)}` }]);
  manager.addMessage('Claude', [
    { type: 'text', text: `working on ${i}` },
    { type: 'tool_use', id: `t${i}`, name: 'read_file', input: { path: `/src/file${i}.ts` } },
  ]);
  manager.addMessage('User', [{ type: 'tool_result', toolUseId: `t${i}`, content: `R${i}:` + 'r'.repeat(resultChars) }]);
  manager.addMessage('Claude', [{ type: 'text', text: `done ${i} ${filler(150)}` }]);
}

const textOf = (content: ContentBlock[]): string =>
  content.map((b) => (b.type === 'text' ? b.text : b.type === 'tool_result' ? String(b.content) : '')).join(' ');
const shape = (messages: Array<{ participant: string; content: ContentBlock[] }>) =>
  messages.map((m) => JSON.stringify([m.participant, m.content]));

/** Turns until a compaction lands, compiling and ticking after each. */
async function driveUntilCompaction(manager: ContextManager, strategy: CompactingStrategy, from = 0, max = 60): Promise<number> {
  const before = strategy.getCompactionRecords().length;
  for (let i = from; i < from + max; i++) {
    addTurn(manager, i);
    await manager.compile(BUDGET);
    await manager.tick();
    if (strategy.getCompactionRecords().length > before) return i;
  }
  throw new Error('no compaction');
}

function assertToolPairs(messages: Array<{ content: ContentBlock[] }>): void {
  const uses = new Set<string>();
  for (const m of messages) {
    for (const b of m.content) {
      if (b.type === 'tool_use') uses.add(b.id);
      if (b.type === 'tool_result') assert.ok(uses.has(b.toolUseId), `tool result ${b.toolUseId} has its call in the request`);
    }
  }
}

describe('CompactingStrategy: trigger and cut', () => {
  it('compacts once the window passes budget − reserveTokens, at a turn start, never between a tool call and its result', async () => {
    const { manager, strategy, calls } = await open({}, () => 'SUMMARY ONE');
    const last = await driveUntilCompaction(manager, strategy);
    assert.ok(last > 3, 'not before the window had grown');
    const [record] = strategy.getCompactionRecords();
    assert.equal(record!.method, 'summarized');
    assert.equal(record!.model, 'fake-summarizer');
    assert.ok(record!.tokensBefore > 3200, `triggered above the threshold (${record!.tokensBefore})`);
    assert.ok(record!.tokensAfter < 3200);
    assert.equal(calls.length, 1);
    assert.ok(!promptOf(calls[0]!).includes('<previous-summary>'), 'a first compaction has no previous summary');

    const compiled = await manager.compile(BUDGET);
    assert.equal(compiled.messages[0]!.participant, 'Context Manager');
    assert.equal(textOf(compiled.messages[0]!.content), 'What do you remember from before?');
    assert.equal(compiled.messages[1]!.participant, 'Claude');
    assert.equal(textOf(compiled.messages[1]!.content), 'SUMMARY ONE');
    const first = compiled.messages[2]!;
    assert.equal(first.participant, 'User');
    assert.match(textOf(first.content), /^request \d+:/, 'the window starts at a user turn');
    assertToolPairs(compiled.messages);
    await manager.close();
  });
});

describe('CompactingStrategy: cache stability and re-compaction', () => {
  it('keeps the prefix byte-stable between compactions and updates the summary with only the new span', async () => {
    let n = 0;
    const { manager, strategy, calls } = await open({}, () => `SUMMARY-${++n}`);
    const last = await driveUntilCompaction(manager, strategy);
    let previous = shape((await manager.compile(BUDGET)).messages);
    let i = last + 1;
    for (; strategy.getCompactionRecords().length === 1; i++) {
      addTurn(manager, i);
      const now = shape((await manager.compile(BUDGET)).messages);
      if (strategy.getCompactionRecords().length === 1) {
        assert.deepEqual(now.slice(0, previous.length), previous, 'a compile between compactions only appends');
      }
      previous = now;
      await manager.tick();
      assert.ok(i < last + 60);
    }
    assert.equal(calls.length, 2);
    const second = promptOf(calls[1]!);
    assert.ok(second.includes('<previous-summary>\nSUMMARY-1\n</previous-summary>'), 'the update prompt carries the previous summary');
    const firstAnchor = strategy.getCompactionRecords()[0]!.anchor.messageId!;
    const firstSpanRequests = promptOf(calls[0]!).match(/request \d+:/g)!;
    for (const r of firstSpanRequests) assert.ok(!second.includes(`[User]: ${r}`), `${r} was summarized before and is not sent again`);
    assert.ok(firstAnchor);
    const compiled = await manager.compile(BUDGET);
    assert.equal(textOf(compiled.messages[1]!.content), 'SUMMARY-2');
    await manager.close();
  });
});

describe('CompactingStrategy: the summarizer input always fits', () => {
  it('reduces and chunks the span for a tiny summarizer window, and clips a single exchange that alone is too big', async () => {
    const WINDOW = 700;
    let n = 0;
    const { manager, strategy, calls } = await open({ summarizerContextTokens: WINDOW, summaryMaxTokens: 150 }, (req) => {
      assert.ok(
        requestTokens(req) + req.config.maxTokens <= WINDOW,
        `request of ${requestTokens(req)} + ${req.config.maxTokens} tokens fits ${WINDOW}`,
      );
      return `RUNNING-${++n}`;
    });
    manager.addMessage('User', [{ type: 'text', text: `huge paste: ${filler(5000)}` }]);
    manager.addMessage('Claude', [{ type: 'text', text: 'noted' }]);
    await driveUntilCompaction(manager, strategy);
    const [record] = strategy.getCompactionRecords();
    assert.equal(record!.method, 'chunked');
    assert.ok(calls.length > 1 && record!.chunks === calls.length);
    assert.equal(record!.level, 4, 'the huge exchange was clipped at level 4');
    assert.ok(calls.slice(1).every((c) => promptOf(c).includes('<previous-summary>')), 'each chunk updates the running summary');
    assert.equal(strategy.getSummary(), `RUNNING-${calls.length}`);
    await manager.close();
  });

  it('shrinks after a context-length rejection', async () => {
    const { manager, strategy, calls } = await open({}, (_req, n) => (n === 1 ? contextLengthError('prompt is too long') : 'SHRUNK'));
    await driveUntilCompaction(manager, strategy);
    assert.equal(calls.length, 2);
    assert.ok(requestTokens(calls[1]!) <= 0.85 * requestTokens(calls[0]!) + 20, 'rebuilt at 85% of the rejected size');
    assert.equal(strategy.getCompactionRecords()[0]!.method, 'summarized');
    assert.equal(strategy.getSummary(), 'SHRUNK');
    await manager.close();
  });
});

describe('CompactingStrategy: the fallback chain', () => {
  it('writes a deterministic summary when every shrink is rejected', async () => {
    const { manager, strategy, calls } = await open({ fallbackModel: 'other' }, () => contextLengthError('prompt is too long'));
    await assert.doesNotReject(driveUntilCompaction(manager, strategy));
    assert.ok(calls.length >= 5, 'the request, then 85/70/50/35%, then chunks below the smallest rejected size');
    const sizes = calls.slice(0, 5).map((c) => JSON.stringify(c.messages).length);
    for (let k = 1; k < 5; k++) assert.ok(sizes[k]! < sizes[k - 1]!, 'each shrink is smaller');
    assert.ok(calls.every((c) => c.config.model === 'fake-summarizer'), 'a context-length exhaustion skips the fallback model');
    const [record] = strategy.getCompactionRecords();
    assert.equal(record!.method, 'deterministic');
    assert.equal(record!.model, null);
    const summary = strategy.getSummary()!;
    assert.match(summary, /^\[Automatic partial summary/);
    assert.match(summary, /read_file x\d+/);
    assert.match(summary, /\/src\/file0\.ts/);
    assert.match(summary, /request 14:/, 'the newest request is kept first');
    assert.match(summary, /Agent replies/);
    assert.match(summary, /Last turns before the cut/);
    // Default cap: a model summary's size (300 x 4), at most 10% of the budget, at least 2000.
    assert.ok(summary.length <= 2000, `summary of ${summary.length} chars is over the default cap`);
    await manager.close();
  });

  it('tries fallbackModel exactly once after another failure', async () => {
    const { manager, strategy, calls } = await open({ fallbackModel: 'backup' }, (req) =>
      req.config.model === 'backup' ? 'FROM BACKUP' : serverError('overloaded', 529));
    await driveUntilCompaction(manager, strategy);
    assert.deepEqual(calls.map((c) => c.config.model), ['fake-summarizer', 'backup']);
    assert.equal(strategy.getCompactionRecords()[0]!.model, 'backup');
    assert.equal(strategy.getSummary(), 'FROM BACKUP');
    await manager.close();
  });

  for (const [what, reply] of [
    ['an empty reply', ''],
    ['a truncated reply', { text: 'half a summ', stopReason: 'max_tokens' }],
    ['a tool call', { text: 'let me check', toolUse: true }],
  ] as const) {
    it(`counts ${what} as a failure: the fallback once, then the deterministic summary`, async () => {
      const { manager, strategy, calls } = await open({ fallbackModel: 'backup' }, () => reply);
      await driveUntilCompaction(manager, strategy);
      assert.equal(calls.filter((c) => c.config.model === 'backup').length, 1);
      assert.equal(calls.length, 2);
      assert.equal(strategy.getCompactionRecords()[0]!.method, 'deterministic');
      await manager.close();
    });
  }

  it('drops the span with a marker when the deterministic summary is off or throws, and nothing throws out of tick or select', async () => {
    for (const variant of ['disabled', 'throws'] as const) {
      const { manager, strategy } = await open(
        { deterministicFallback: variant !== 'disabled' },
        () => serverError('down', 500),
      );
      if (variant === 'throws') {
        (strategy as unknown as { deterministicSummary: () => string }).deterministicSummary = () => { throw new Error('boom'); };
      }
      await assert.doesNotReject(driveUntilCompaction(manager, strategy));
      assert.equal(strategy.getCompactionRecords()[0]!.method, 'dropped', variant);
      const compiled = await manager.compile(BUDGET);
      assert.equal(textOf(compiled.messages[1]!.content), COMPACTION_DROPPED_MARKER);
      assertToolPairs(compiled.messages);
      await manager.close();
    }
  });

  it('makes no model call when pruning old tool results is enough', async () => {
    const { manager, strategy, calls } = await open({}, () => 'never');
    let i = 0;
    for (; strategy.getCompactionRecords().length === 0; i++) {
      addTurn(manager, i, 1500);
      await manager.compile(BUDGET);
      await manager.tick();
      assert.ok(i < 40);
    }
    assert.equal(calls.length, 0);
    const [record] = strategy.getCompactionRecords();
    assert.equal(record!.method, 'pruned');
    assert.ok(record!.tokensAfter < record!.tokensBefore);
    assert.equal(strategy.getSummary(), undefined, 'pruning writes no summary');
    const compiled = await manager.compile(BUDGET);
    const results = compiled.messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
    assert.match(String(results[0]!.content), /^\[tool result omitted: \d+ chars\]$/, 'an old result is a stub');
    assert.match(String(results.at(-1)!.content), /^R\d+:r+$/, 'the newest result is intact');
    assertToolPairs(compiled.messages);
    await manager.close();
  });
});

describe('CompactingStrategy: guards', () => {
  it('pauses after maxIneffectiveCompactions compactions that leave the window above the threshold, until a new message', async () => {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    try {
      // A summary of ~3400 tokens alone is above the 3200 threshold, so no compaction is effective.
      const { manager, strategy, calls } = await open(
        { budgetTokens: 5800, reserveTokens: 2600 },
        () => 'big summary '.repeat(820),
      );
      let i = 0;
      while (calls.length === 0) {
        addTurn(manager, i++);
        await manager.tick();
        assert.ok(i < 40);
      }
      for (let k = 0; k < 4; k++) await manager.tick();
      const paused = calls.length;
      assert.ok(warnings.some((w) => w.includes('compaction pauses until a new message arrives')), 'warned');
      for (let k = 0; k < 3; k++) await manager.tick();
      assert.equal(calls.length, paused, 'no compaction while paused');
      addTurn(manager, i++);
      await manager.tick();
      assert.ok(calls.length > paused, 'a new message allows another try');
      await manager.close();
    } finally {
      console.warn = warn;
    }
  });

  it('reports not ready while compacting, refuses an overflowing compile for readinessTimeoutMs, then drops the span', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { manager, strategy } = await open({ readinessTimeoutMs: 100 }, async () => { await gate; return 'LATE'; });
    let i = 0;
    while (strategy.checkReadiness().ready) {
      addTurn(manager, i++);
      await manager.compile(BUDGET); // starts the compaction in the background
      assert.ok(i < 40);
    }
    assert.ok(!manager.isReady());
    for (let k = 0; k < 4; k++) addTurn(manager, i++);
    await assert.rejects(manager.compile(BUDGET), (err: unknown) => err instanceof OverBudgetError && err.clearedBy.includes('compression'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(manager.isReady(), 'ready again once the timeout passed');
    const compiled = await manager.compile(BUDGET);
    assert.equal(textOf(compiled.messages[1]!.content), COMPACTION_DROPPED_MARKER);
    release();
    await manager.tick();
    const methods = strategy.getCompactionRecords().map((r) => r.method);
    assert.equal(methods[0], 'dropped');
    assert.ok(!methods.includes('summarized'), 'the late summary was for a window that had moved, so it was not committed');
    await manager.close();
  });
});

describe('CompactingStrategy: persistence', () => {
  it('keeps the summary across a reopen and on a branch', async () => {
    const path = freshPath();
    const first = await open({}, () => 'DURABLE SUMMARY', path);
    const last = await driveUntilCompaction(first.manager, first.strategy);
    const before = shape((await first.manager.compile(BUDGET)).messages);
    await first.manager.close();

    const reopened = await open({}, () => 'unused', path);
    assert.equal(reopened.strategy.getSummary(), 'DURABLE SUMMARY');
    assert.deepEqual(shape((await reopened.manager.compile(BUDGET)).messages), before, 'the same request after a reopen');

    addTurn(reopened.manager, last + 1);
    const tip = reopened.manager.addMessage('User', [{ type: 'text', text: 'branch here' }]);
    const alt = reopened.manager.branchAt(tip, 'alt');
    await reopened.manager.switchBranch(alt);
    assert.equal(reopened.strategy.getSummary(), 'DURABLE SUMMARY');
    const onBranch = await reopened.manager.compile(BUDGET);
    assert.equal(textOf(onBranch.messages[1]!.content), 'DURABLE SUMMARY');
    assert.equal(reopened.calls.length, 0);
    await reopened.manager.close();
  });
});

describe('CompactingStrategy: the summary without a model', () => {
  type Det = { deterministicSummary: (span: unknown[], previous?: string) => string; deterministicSummaryCap: () => number; lastBudget?: number };
  const msg = (participant: string, content: ContentBlock[]) => ({ id: Math.random().toString(36), sequence: 0, participant, content, timestamp: new Date() });

  it('keeps agent replies, tool errors, the last turns, and redacts secrets', () => {
    const strategy = new CompactingStrategy({ ...BASE, deterministicSummaryMaxChars: 20_000 }) as unknown as Det;
    const span = [
      msg('User', [{ type: 'text', text: 'deploy it, the key is sk-ant-api03-abcdefghijklmnopqrstuvwx and password=hunter22secret' }]),
      msg('Claude', [{ type: 'text', text: 'I decided to deploy to staging first.' }, { type: 'tool_use', id: 't1', name: 'bash', input: { path: '/srv/app.ts' } }]),
      msg('User', [{ type: 'tool_result', toolUseId: 't1', toolName: 'bash', content: 'Error: connection refused, token ghp_abcdefghijklmnopqrstuvwxyz0123456789' }]),
      msg('Claude', [{ type: 'text', text: 'Staging is down, I will retry after the restart.' }]),
      msg('User', [{ type: 'tool_result', toolUseId: 't2', toolName: 'read_file', content: 'plain content', isError: true }]),
    ];
    const summary = strategy.deterministicSummary(span, 'Earlier: Bearer abcdefghijklmnopqrstuvwxyz used');
    assert.match(summary, /Agent replies \(oldest first\):\n- I decided to deploy to staging first\./);
    assert.match(summary, /Errors \(oldest first\):\n- bash: Error: connection refused/);
    assert.match(summary, /- read_file: plain content/, 'an isError result counts as an error');
    assert.match(summary, /Last turns before the cut/);
    assert.match(summary, /AGENT: tool calls: bash; I decided/);
    assert.match(summary, /TOOL: bash: Error/);
    assert.match(summary, /Files touched: \/srv\/app\.ts/);
    for (const secret of ['sk-ant-api03-abcdefghijklmnopqrstuvwx', 'hunter22secret', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'Bearer abcdefghijklmnopqrstuvwxyz']) {
      assert.ok(!summary.includes(secret), `${secret} leaked`);
    }
    assert.match(summary, /\[REDACTED\]/);
  });

  it('sizes the default cap from summaryMaxTokens and the budget, and honours an explicit cap', () => {
    const big = new CompactingStrategy({ ...BASE, summaryMaxTokens: 4000 }) as unknown as Det;
    assert.equal(big.deterministicSummaryCap(), 16_000, 'no budget known: the size of a model summary');
    big.lastBudget = 200_000;
    assert.equal(big.deterministicSummaryCap(), 16_000, '10% of a 200k budget is more than a model summary');
    big.lastBudget = 30_000;
    assert.equal(big.deterministicSummaryCap(), 12_000, '10% of a 30k budget');
    big.lastBudget = 1_000;
    assert.equal(big.deterministicSummaryCap(), 2000, 'never under 2000');
    const explicit = new CompactingStrategy({ ...BASE, deterministicSummaryMaxChars: 5000 }) as unknown as Det;
    explicit.lastBudget = 200_000;
    assert.equal(explicit.deterministicSummaryCap(), 5000);
  });
});
