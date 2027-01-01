// Runs scripts/benchmark-kv-unified-certificate.mjs on a small fixture. The
// script imports the TypeScript sources and is meant for Bun; here a resolve
// hook hands it the built files instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CanonicalSummaryForest } from '../../src/adaptive/kv-unified.js';
import { MockChronicle } from './harness.js';

const SCRIPT = fileURLToPath(new URL('../../../scripts/benchmark-kv-unified-certificate.mjs', import.meta.url));

const dataUrl = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const HOOK = dataUrl(`export const resolve = (specifier, context, next) => next(
  specifier.startsWith('../src/') ? specifier.replace('../src/', '../dist/src/').replace(/\\.ts$/, '.js') : specifier,
  context);`);
const REGISTER = dataUrl(`import { register } from 'node:module'; register(${JSON.stringify(HOOK)});`);

test('--baseline times the full solver when the captured options have the certificate on', () => {
  const chronicle = new MockChronicle({ recallPairTokens: 55 });
  for (let i = 0; i < 4; i++) chronicle.addChunk({ id: `c${i}`, rawTokens: 90 });
  chronicle.produceL1(['c0', 'c1']);
  chronicle.produceL1(['c2', 'c3']);
  const inputs = {
    chunks: chronicle.chunks, summaries: chronicle.summaries,
    recallPairTokens: chronicle.recallPairTokens, headTokens: 0, tailTokens: 0,
    headChunkIds: new Set<string>(), tailChunkIds: new Set<string>(),
  };
  const forestOptions = { preserveGapBearingSummaries: true };
  const leaves = new CanonicalSummaryForest(inputs, forestOptions).orderedLeaves();
  const options = {
    maxTokens: 400, adoptEpsilon: 2000, hysteresisCertificate: true,
    presentation: {
      currentSeq: 2,
      leaves: new Map(leaves.map((leaf) => [leaf.id, { level: 0, repHash: `raw:${leaf.id}`, lastChangedSeq: 1 }])),
    },
  };

  const dir = mkdtempSync(join(tmpdir(), 'certificate-benchmark-'));
  try {
    const fixture = join(dir, 'fixture.json');
    const report = join(dir, 'report.json');
    writeFileSync(fixture, JSON.stringify({ inputs, options, forestOptions }, (_key, value) =>
      value instanceof Map ? { $map: [...value] } : value instanceof Set ? { $set: [...value] } : value));
    const run = spawnSync(process.execPath,
      ['--import', REGISTER, SCRIPT, '--fixture', fixture, '--baseline', '--report', report],
      { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);

    const { runs, baseline } = JSON.parse(readFileSync(report, 'utf8'));
    // A certified exit propagates no labels, so it reports no statistics.
    assert.ok(baseline.propagation?.labelsCreated > 0, 'the baseline was certified, not solved in full');
    assert.equal(baseline.frontierHash, runs[0].frontierHash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
