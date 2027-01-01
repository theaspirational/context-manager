import { it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A misspelled setting name in these scripts is dropped silently when they run,
// so only the type checker can catch it (#392). Each name here is misspelled.
const MISSPELLINGS = {
  'resident-settings.ts': [
    ["'witnessedIdentityReminder',", "'witnessedIdentityRemindr',"], // passed on from the recipe
    ['.headWindowTokens ??', '.headWindowTokns ??'], // read from the recipe
    ['autoTickOnNewMessage:', 'autoTickOnNewMesage:'], // set by the tooling
  ],
  'external-memory-main.ts': [
    ['auditOnly:', 'auditOnyl:'], // every open of the store
    ['hierarchical: true', 'hierarchicl: true'], // the open an edit makes
  ],
};

it('a misspelled setting name in the offline tooling fails the type check', () => {
  // Misspelled copies under dist/, checked with the project's own settings.
  const dir = mkdtempSync(join(process.cwd(), 'dist', 'setting-names-'));
  try {
    for (const [file, misspellings] of Object.entries(MISSPELLINGS)) {
      let source = readFileSync(join('scripts', file), 'utf8');
      for (const [right, wrong] of misspellings) {
        assert.equal(source.split(right!).length, 2, `expected ${right} exactly once in ${file}`);
        source = source.replace(right!, wrong!);
      }
      // A copy sits one level deeper than its script, so its imports of the sources do too.
      writeFileSync(join(dir, file), source.replaceAll("'../src/", "'../../src/"));
    }
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
      extends: '../../tsconfig.json',
      compilerOptions: { noEmit: true, composite: false, rootDir: '../..' },
      include: [],
      files: Object.keys(MISSPELLINGS),
    }));

    const tsc = join(process.cwd(), 'node_modules/typescript/bin/tsc');
    const checked = spawnSync(process.execPath, [tsc, '-p', dir, '--pretty', 'false'], { encoding: 'utf8' });

    const report = checked.stdout + checked.stderr;
    const errors = report.split('\n').filter((line) => line.includes('error TS'));
    const names = Object.values(MISSPELLINGS).flat()
      .map(([, wrong]) => wrong!.match(/\w+/)![0]);
    for (const name of names) {
      assert.ok(errors.some((line) => line.includes(name)), `${name} passed the type check\n${report}`);
    }
    // Nothing else is wrong with the copies.
    assert.deepEqual(errors.filter((line) => !names.some((name) => line.includes(name))), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
