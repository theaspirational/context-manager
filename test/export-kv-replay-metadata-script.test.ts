/**
 * Issue #388: scripts/export-kv-replay-metadata.mjs threw at its first strategy
 * call, loadCalibration without options, and wrote nothing. Run as an operator
 * runs it, it writes every message's metadata, priced by a still-valid
 * multiplier the store records, and leaves that record as it was.
 *
 * Issue #610: scripts/replay-kv-unified-messages.mjs refused an export of any
 * store with a message that maxMessageTokens cuts, since it worked out each
 * raw cost itself. It takes the costs the exporter writes, the strategy's own.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { AutobiographicalStrategy, ContextManager } from '../src/index.js';

const EXPORT = join(process.cwd(), 'scripts/export-kv-replay-metadata.mjs');
const CAPTURE = join(process.cwd(), 'scripts/benchmark-kv-unified-certificate.mjs');
const REPLAY = join(process.cwd(), 'scripts/replay-kv-unified-messages.mjs');
const dir = mkdtempSync(join(tmpdir(), 'export-kv-replay-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const CONFIG = { adaptiveResolution: true, foldingStrategy: 'kv-unified' as const, autoTickOnNewMessage: false };

/** The runtime directory the script imports from: this build, and a stand-in
 *  for the host package that reads the recipe. */
function runtimeDir(): string {
  const runtime = join(dir, 'runtime');
  const built = (module: string) => pathToFileURL(join(process.cwd(), 'dist/src', module)).href;
  const files = {
    'package.json': '{"type":"module"}',
    'context-manager/src/context-manager.ts': `export { ContextManager } from '${built('context-manager.js')}';`,
    'context-manager/src/strategies/autobiographical.ts':
      `export { AutobiographicalStrategy } from '${built('strategies/autobiographical.js')}';`,
    'context-manager/src/adaptive/kv-unified-pareto.ts':
      `export { ParetoKvUnifiedPolicySolver } from '${built('adaptive/kv-unified-pareto.js')}';`,
    'forking-knowledge-miner/src/framework-strategy.ts':
      'export const buildFrameworkStrategy = (recipe) => ({ config: recipe.agent.strategy });',
    'forking-knowledge-miner/src/recipe.ts': 'export const validateRecipe = (recipe) => recipe;',
  };
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(runtime, name)), { recursive: true });
    writeFileSync(join(runtime, name), source);
  }
  return runtime;
}

/** Node flags that let a script's imports of this repository's `src/*.ts` load
 *  the built modules instead, which Node alone can't do. */
function builtSourceFlags(): string[] {
  const url = (...path: string[]) => JSON.stringify(pathToFileURL(join(process.cwd(), ...path, '/')).href);
  const data = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
  const hooks = data(`export async function resolve(specifier, context, next) {
    const to = specifier.startsWith('.') ? new URL(specifier, context.parentURL).href : specifier;
    if (!to.startsWith(${url('src')})) return next(specifier, context);
    return next(to.replace(${url('src')}, ${url('dist', 'src')}).replace(/\\.ts$/, '.js'), context);
  }`);
  return ['--import', data(`import { register } from 'node:module'; register(${JSON.stringify(hooks)});`)];
}

/** Opens the store under the namespace the script reads. */
async function onStore<T>(path: string, use: (manager: ContextManager, strategy: any) => T | Promise<T>,
  config: ConstructorParameters<typeof AutobiographicalStrategy>[0] = CONFIG): Promise<T> {
  const strategy = new AutobiographicalStrategy(config);
  const manager = await ContextManager.open({ path, strategy, namespace: 'agents/Sill' });
  try {
    return await use(manager, strategy);
  } finally {
    await manager.close();
  }
}

describe('export-kv-replay-metadata script', () => {
  const runtime = runtimeDir();
  const recipe = join(dir, 'recipe.json');
  writeFileSync(recipe, JSON.stringify({ agent: { model: 'stub', strategy: CONFIG } }));

  // The flag lets Node releases before 22.18 import the runtime's .ts files.
  const spawnScript = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', ...args],
    { encoding: 'utf8', timeout: 60_000 });

  function runScript(args: string[]) {
    const run = spawnScript(args);
    assert.equal(run.status, 0, run.stderr);
  }

  function runExport(store: string, output: string, recipePath = recipe) {
    runScript([EXPORT, runtime, store, recipePath, output]);
    return JSON.parse(readFileSync(output, 'utf8')) as
      { messages: Array<{ id: string; postStripTokens: number; rawTokens: number }> };
  }

  it("writes every message's metadata, priced by the store's multiplier, and leaves the record", async () => {
    const store = join(dir, 'store');
    const ids: string[] = [];
    await onStore(store, async (manager) => {
      for (let i = 0; i < 6; i++) {
        ids.push(await manager.addMessage(i % 2 ? 'Sill' : 'user', [{ type: 'text', text: `message ${i} ${'word '.repeat(20)}` }]));
      }
    });

    const plain = runExport(store, join(dir, 'plain.json'));
    assert.deepEqual(plain.messages.map((m) => m.id), ids);

    // From an older pricing epoch that repriced nothing here: a committing
    // load would keep the multiplier and re-stamp the record.
    const record = { multiplier: 1.5, at: 1, pricing: 1 };
    await onStore(store, (_manager, strategy) => strategy.store.setStateJson(strategy.calibrationStateId, record));

    const calibrated = runExport(store, join(dir, 'calibrated.json'));
    assert.deepEqual(calibrated.messages.map((m) => m.postStripTokens),
      plain.messages.map((m) => Math.round(m.postStripTokens * 1.5)));

    await onStore(store, (_manager, strategy) => {
      assert.deepEqual(strategy.store.getStateJson(strategy.calibrationStateId), record);
    });
  });

  it('is replayed for a store with messages that maxMessageTokens cuts', async () => {
    const config = {
      ...CONFIG, headWindowTokens: 100, recentWindowTokens: 800, maxMessageTokens: 200,
      kvUnified: {
        policy: {
          alpha: 0.7, budgetLowRatio: 0.5, budgetHighRatio: 0.9, budgetUnderLambda: 10, budgetOverLambda: 10,
          cacheLambda: 1, cacheScale: 1000, cacheReadPrice: 0.1, cacheWritePrice: 1.25,
          continuityLambda: 1, continuityScale: 1000, continuityRecencyHalfLifeTokens: 1000,
          continuityRecencyFloor: 0.2, continuityStableHalfLife: 10, continuityStableFloor: 0.25,
        },
        tokenBucketSize: 100, continuityBucketSize: 100, fidelityBucketSize: 100, labelCeiling: 10_000,
        adoptEpsilon: 0, treeifyNonContiguousSummaries: false, preserveGapBearingSummaries: false,
      },
    };
    const cappedRecipe = join(dir, 'capped-recipe.json');
    writeFileSync(cappedRecipe, JSON.stringify({ agent: { model: 'stub', strategy: config } }));

    // A long text in the head, the middle and the recent window, and a long
    // thinking block, which the cap doesn't shorten.
    const store = join(dir, 'capped-store');
    const long = { type: 'text' as const, text: 'word '.repeat(400) };
    await onStore(store, async (manager, strategy) => {
      for (let i = 0; i < 20; i++) {
        const short = { type: 'text' as const, text: `message ${i} ${'word '.repeat(60)}` };
        await manager.addMessage(i % 2 ? 'Sill' : 'user',
          i === 0 || i === 8 || i === 18 ? [long]
          : i === 9 ? [{ type: 'thinking', thinking: 'word '.repeat(400), signature: 'sig' }, short]
          : [short]);
      }
      const pricing = (AutobiographicalStrategy as any).CALIBRATION_PRICING_EPOCH;
      strategy.store.setStateJson(strategy.calibrationStateId, { multiplier: 1.5, at: 1, pricing });
    }, config);
    cpSync(store, join(dir, 'capped-capture'), { recursive: true });

    const built = builtSourceFlags();
    const fixture = join(dir, 'fixture.json');
    // The capture writes the fixture, then benchmarks a certificate for it and
    // fails where there is none, which the replay has no use for.
    const capture = spawnScript([...built, CAPTURE, '--capture', '--runtime', runtime,
      '--store-copy', join(dir, 'capped-capture'), '--recipe', cappedRecipe, '--fixture', fixture]);
    assert.ok(existsSync(fixture), capture.stderr);
    const metadata = join(dir, 'capped.json');
    const { messages } = runExport(store, metadata, cappedRecipe);
    // The cap cut all three long texts, and their costs with them.
    for (const i of [0, 8, 18]) assert.ok(messages[i].rawTokens < messages[i].postStripTokens, `message ${i}`);

    const output = join(dir, 'replay');
    runScript([...built, REPLAY, '--fixture', fixture, '--metadata', metadata, '--output', output, '--count', '3']);
    assert.equal(JSON.parse(readFileSync(join(output, 'summary.json'), 'utf8')).successes, 3);

    // A file from before the exporter wrote raw costs is named as one.
    const older = join(dir, 'older.json');
    writeFileSync(older, JSON.stringify({ ...JSON.parse(readFileSync(metadata, 'utf8')),
      messages: messages.map(({ rawTokens: _raw, ...message }) => message) }));
    const refused = spawnScript([...built, REPLAY, '--fixture', fixture, '--metadata', older,
      '--output', join(dir, 'refused'), '--count', '3']);
    assert.match(refused.stderr, /metadata has no rawTokens; export it again/);
  });
});
