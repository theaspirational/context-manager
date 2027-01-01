/**
 * Issue #388: scripts/export-kv-replay-metadata.mjs threw at its first strategy
 * call, loadCalibration without options, and wrote nothing. Run as an operator
 * runs it, it writes every message's metadata, priced by a still-valid
 * multiplier the store records, and leaves that record as it was.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { AutobiographicalStrategy, ContextManager } from '../src/index.js';

const EXPORT = join(process.cwd(), 'scripts/export-kv-replay-metadata.mjs');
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

/** Opens the store under the namespace the script reads. */
async function onStore<T>(path: string, use: (manager: ContextManager, strategy: any) => T | Promise<T>): Promise<T> {
  const strategy = new AutobiographicalStrategy(CONFIG);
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

  function runExport(store: string, output: string) {
    // The flag lets Node releases before 22.18 import the runtime's .ts files.
    const run = spawnSync(process.execPath, ['--experimental-strip-types', EXPORT, runtime, store, recipe, output],
      { encoding: 'utf8', timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(readFileSync(output, 'utf8')) as { messages: Array<{ id: string; postStripTokens: number }> };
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
});
