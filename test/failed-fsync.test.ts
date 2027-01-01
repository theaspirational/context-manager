/**
 * After an fsync of the store's log fails, acceptRound names and logs the
 * loss, and the same open manager accepts rounds again once the disk recovers
 * (#384).
 *
 * Chronicle 0.6 and 0.7 fail every sync from then on, until the store is
 * reopened; 0.8 and later write the records since the last good fsync again
 * and retry it at the next sync or write. The fsync here really fails: for
 * the length of a sync, the log's file descriptor is pointed at /dev/null,
 * where an fsync gives EINVAL. That needs /proc, so the test runs on Linux
 * only.
 */

import { it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextManager, DurabilityLostError, PassthroughStrategy } from '../src/index.js';

const BUDGET = { maxTokens: 1_000_000, reserveForResponse: 0 };

/** The descriptor this process has open on `file`. */
function descriptorOf(file: string): number {
  const open = readdirSync('/proc/self/fd').filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === file;
    } catch {
      return false; // the descriptor the listing itself used
    }
  });
  assert.equal(open.length, 1, `premise: one descriptor is open on ${file}`);
  return Number(open[0]);
}

/** Opens `file` at descriptor `fd`, in place of what is open there. */
function pointAt(fd: number, file: string): void {
  closeSync(fd);
  // An open takes the lowest free descriptor, so fill the free ones below it.
  const below: number[] = [];
  let got = openSync(file, 'r+');
  while (got < fd) {
    below.push(got);
    got = openSync(file, 'r+');
  }
  for (const other of below) closeSync(other);
  assert.equal(got, fd, 'premise: the descriptor is free to take');
}

it('accepts a round that a failed fsync of the log refused, and later ones, on the same manager once the disk recovers', { skip: process.platform !== 'linux' }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cm-failed-fsync-')));
  const path = join(dir, 'store');
  const open = () => ContextManager.open({ path, strategy: new PassthroughStrategy(), namespace: 'agents/tester' });
  const round = async (text: string) => {
    cm.addMessage('user', [{ type: 'text', text }]);
    cm.acceptRound({ provenance: (await cm.compile(BUDGET)).provenance! });
  };
  const logged = mock.method(console, 'error', () => {});
  let cm = await open();
  try {
    await round('before');
    cm.addMessage('user', [{ type: 'text', text: 'refused' }]);
    const provenance = (await cm.compile(BUDGET)).provenance!;

    const log = join(path, 'records.log');
    const fd = descriptorOf(log);
    const store = cm.getStore();
    const sync = store.sync.bind(store);
    store.sync = () => {
      pointAt(fd, '/dev/null');
      try {
        sync();
      } finally {
        pointAt(fd, log);
      }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => cm.acceptRound({ provenance }), (error) => error instanceof DurabilityLostError);
    }

    store.sync = sync;
    cm.acceptRound({ provenance });
    await round('later');
    assert.deepEqual(
      logged.mock.calls.map((call) => /^\[context-manager\] .*sync\(\) makes the retry.* ns=agents\/tester$/.test(String(call.arguments[0]))),
      [true],
      'one line, with how chronicle says the store recovers',
    );
    cm.close();

    cm = await open();
    assert.deepEqual(
      cm.getAllMessages().map((m) => (m.content[0] as { text: string }).text),
      ['before', 'refused', 'later'],
      'a reopen finds every message',
    );
  } finally {
    logged.mock.restore();
    try {
      if (!cm.getStore().isClosed()) cm.getStore().close();
    } catch {
      // A store still stuck fails its close too. The test's own failure is the one to report.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
