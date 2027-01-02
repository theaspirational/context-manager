/**
 * Audit a store's summary topology: every summary whose leaves are not
 * contiguous among chunk-owned messages in the order of the strategy's
 * view, record order in legacy mode and window order once a host presents
 * rows (crossed ownership — issue #122 cross-era merges, restore/branch
 * interleavings, hand surgery), of a manager opened without `isolate`:
 * the script opens the namespace's shared `messages` slot, so an isolated
 * manager's slot isn't audited, as before.
 * It runs the same audit as `initialize` (topologyPolicy), over the messages
 * the chunk records and L1s own and those no record owns that a start would
 * chunk. Which those are depends mainly on the resident's head window, recent
 * window and chunk size, which the store doesn't hold: pass them as the
 * resident has them (--head-window-tokens, --recent-window-tokens,
 * --target-chunk-tokens), or the audit can name a hole that the resident's
 * start doesn't find, or miss one it does. The text output prints the values
 * it used. Where no record owns a message whose metadata says agent-framework
 * hides it from the resident (see resident-view), the audit leaves it out,
 * and prints how many it left out (`hiddenMessages` in the JSON): the
 * resident's start never chunks those.
 * An open that sees them, as drain-autobiographical does, can still find a
 * hole there. A hidden message that a record or L1 owns counts as any other,
 * here and in repair-topology's plan, and takes room in the recent window: so
 * the audit can name a hole that the resident's start doesn't.
 * The resident's other settings aren't read, and any that prices, prunes,
 * pins or hides messages can make the answers differ all the same
 * (attachmentsIgnoreSize, toolResultMaxLastN, a viewFilter of its own, and
 * foldingStrategy where a pin has a level or cap, for example). For its exact
 * settings, open a copy with its own strategy and ContextManager.open
 * options, `auditOnly: true` and `topologyPolicy: 'report'`, and read
 * getTopologyViolations(). The answer is for the store as it stands: a start
 * after more messages can chunk ones the recent window still holds now. Once
 * a host presents rows, a start first lets go of what covers rows that left
 * the window and, under topologyPolicy 'reject', drops the summaries still
 * crossed and those above them, and refuses the store only for what is
 * crossed after that. The audit names them all the same.
 *
 * Usage:
 *   node dist/scripts/audit-topology.js <store-path> [--namespace <ns>] [--json] [--carry-preview[=drain]] [chunking settings] [run settings]
 *
 * It also lists the summaries no merge can take as the store stands
 * (`getStrandedSummaries()`), by the run rule, which reads the resident's run
 * settings; the store doesn't hold them, so pass them as the resident has
 * them (--merge-threshold, --merge-max-span and --merge-hold, each also as
 * --flag=value, --no-speculative-production and --carry-stranded-summaries;
 * see --help). The text output prints the values it used.
 *
 * --carry-preview lists what the carry rule (`carryStrandedSummaries`) would
 * do to the store as it stands under those settings, whether or not the
 * resident has it set: each carry and each merge that would then land, in
 * order (`previewCarries()`). It reads the store as the resident's own merge
 * check does; --carry-preview=drain reads it as drain-autobiographical does,
 * and says so when chunks still wait for compression: a drain lands those
 * first, so the steps are provisional until they have (`chunksWaiting`).
 * It writes nothing more than the audit-only open already does.
 *
 * Exit code 0 = no topology violation, 2 = violations found, 1 = could not
 * open. Stranded summaries, and a stranded check that couldn't run, are
 * reported, not counted in the exit code.
 * Opens the store audit-only: no new frontier chunk is kept or recorded (the
 * audit cuts them for itself and drops them), no merge enqueue, and no
 * dropping of queued merges the grouping grammar refuses. The open still
 * writes. Opening a chronicle store takes its lock and may rewrite its state
 * index, and loading persists the strategy's repair of what readers can't
 * use (see `auditOnly`). So run it on a stopped resident's store, and on a
 * copy to keep the store as it was.
 */

import { ContextManager, AutobiographicalStrategy } from '../src/index.js';
import { hiddenLine, withoutHiddenUnowned } from './resident-view.js';
import { flagValue, positionalArg, runsFromArgs, runsLine, RUN_VALUE_FLAGS, RUNS_USAGE, chunkingFromArgs, chunkingLine, CHUNKING_VALUE_FLAGS, CHUNKING_USAGE } from './run-flags.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const usage = 'Usage: audit-topology <store-path> [--namespace <ns>] [--json] [--carry-preview[=drain]]\n' +
    '  the topology audit reads these resident settings, for messages no chunk owns yet (pass them as the resident has them):\n' + CHUNKING_USAGE + '\n' +
    '  --carry-preview lists what carryStrandedSummaries would do to the store as it stands: each carry, and each merge that\n' +
    '  would then land, in order, read as the resident\'s own merge check reads the store (=drain: as drain-autobiographical does)\n' +
    '  the stray list and the preview read these resident settings (pass them as the resident has them):\n' + RUNS_USAGE;
  if (args.includes('--help')) { console.log(usage); process.exit(0); }
  const namespace = flagValue(args, '--namespace');
  if (typeof namespace === 'object') { console.error(namespace.error); process.exit(1); }
  const storePath = positionalArg(args, ['--namespace', ...RUN_VALUE_FLAGS, ...CHUNKING_VALUE_FLAGS]);
  if (typeof storePath === 'object') { console.error(storePath.error); process.exit(1); }
  if (!storePath) {
    console.error(usage);
    process.exit(1);
  }
  const runs = runsFromArgs(args);
  if ('error' in runs) { console.error(runs.error); process.exit(1); }
  const chunking = chunkingFromArgs(args);
  if ('error' in chunking) { console.error(chunking.error); process.exit(1); }
  const json = args.includes('--json');
  const previewAs = args.find((a) => a === '--carry-preview' || a.startsWith('--carry-preview='));
  if (previewAs !== undefined && previewAs !== '--carry-preview' && previewAs !== '--carry-preview=drain') {
    console.error(`--carry-preview takes no value, or drain; got ${previewAs}`);
    process.exit(1);
  }
  const strategy = new AutobiographicalStrategy({
    adaptiveResolution: true,
    hierarchical: true,
    autoTickOnNewMessage: false,
    topologyPolicy: 'report',
    auditOnly: true,
    ...chunking,
    mergeThreshold: runs.mergeThreshold,
    mergeMaxSourceSpanMessages: runs.mergeMaxSourceSpanMessages,
    mergeHoldSummaryIds: runs.mergeHoldSummaryIds,
    speculativeProduction: runs.speculativeProduction,
    carryStrandedSummaries: runs.carryStrandedSummaries,
  });
  const membrane = { complete: async () => ({ content: [{ type: 'text', text: '[audit]' }] }) };
  const viewFilter = withoutHiddenUnowned(storePath, namespace);
  const manager = await ContextManager.open({
    path: storePath, strategy, membrane: membrane as never, ...(namespace ? { namespace } : {}),
    viewFilter,
  });
  try {
    const violations = strategy.getTopologyViolations();
    const hiddenMessages = manager.getAllMessages().filter((message) => !viewFilter(message)).length;
    const debt = strategy.getCompressionDebt();
    const stranded = strategy.getStrandedSummaries();
    const preview = previewAs === undefined ? undefined : strategy.previewCarries({ asDrain: previewAs === '--carry-preview=drain' });
    const internals = strategy as unknown as { summaries: Array<{ level: number }>; chunks: Array<{ summaryId?: string }> };
    const levels: Record<string, number> = {};
    for (const s of internals.summaries) levels[`L${s.level}`] = (levels[`L${s.level}`] ?? 0) + 1;
    const linked = internals.chunks.filter((c) => c.summaryId).length;
    const seen = `${internals.summaries.length} summaries (${Object.entries(levels).map(([k, v]) => `${k}:${v}`).join(' ') || 'none'}), ` +
      `${internals.chunks.length} chunks (${linked} linked to an L1)`;
    if (internals.summaries.length === 0 || (internals.chunks.length > 0 && linked === 0)) {
      console.error(`⚠️ audit saw ${seen} — ${internals.summaries.length === 0 ? 'a store with no summaries has nothing to audit' : 'no chunk is linked to an L1'}; ` +
        `check the namespace (--namespace agents/<Name>) and that the copy carries the strategy state.`);
    }
    if (json) {
      console.log(JSON.stringify({ store: storePath, namespace, messages: manager.getMessageCount(), summaries: internals.summaries.length, levels, chunks: internals.chunks.length, linkedChunks: linked, runs, chunking, hiddenMessages, violations, debt, stranded, ...(preview ? { carryPreview: preview } : {}) }, null, 2));
    } else {
      console.log(`${storePath}${namespace ? ` (${namespace})` : ''}: ${manager.getMessageCount()} messages, ${seen}, ` +
        `${violations.length} topology violation(s), compression debt ${debt.state}`);
      // What the report couldn't read, what that means and what to do, a line each.
      if (debt.error !== undefined) for (const line of debt.error.split('\n')) console.log(`  ${line}`);
      console.log(`  ${chunkingLine(chunking)}`);
      if (hiddenMessages > 0) console.log(`  ${hiddenLine(hiddenMessages)}`);
      console.log(`  ${runsLine(runs)}`);
      if (stranded.summaries === null) {
        const same = stranded.error === debt.error;
        console.log(`  stranded summaries: not checked${same ? ' (see above)' : ':'}`);
        if (!same) for (const line of stranded.error.split('\n')) console.log(`    ${line}`);
      }
      for (const s of stranded.summaries ?? []) {
        const name = { 'compression-quarantine': 'quarantined chunk', 'merge-quarantine': 'quarantined merge', hold: 'operator hold on' } as const;
        const lift = (b: (typeof s.beside)[number]): string => ({
          'compression-quarantine': `quarantine ${b.id} is cleared (clearCompressionRefusalQuarantine, a strategy method connectome-host has no command for) and the chunk compresses`,
          'merge-quarantine': `merge ${b.id} is cleared (the strategy's clearMergeQuarantine, or a drain run with --clear-merge-quarantine=${b.id}) and what it held merges`,
          hold: `the hold on ${b.id} is lifted (mergeHoldSummaryIds)`,
        })[b.kind];
        const sides: string[] = [];
        for (const side of ['before', 'after'] as const) {
          const here = s.beside.filter((b) => b.side === side);
          if (here.length === 0) continue;
          const names = `${side} it, ${here.map((b) => `${name[b.kind]} ${b.id}`).join(' and ')}`;
          const ownLevel = here.filter((b) => b.kind === 'merge-quarantine' && b.level === s.level);
          const lifts = here.map((b) => (ownLevel.includes(b) ? `merge ${b.id} is cleared (the strategy's clearMergeQuarantine, or a drain run with --clear-merge-quarantine=${b.id})` : lift(b)));
          sides.push(`${names}: once ${lifts.join(' and ')}, it may merge with what then stands there` +
            (ownLevel.length > 0 ? `, unless a clear queues ${ownLevel.map((b) => `${b.id}'s`).join(' or ')} own group again at once, which leaves this summary out` : ''));
        }
        const rebuild = 'a rebuild (repair-topology --mode rebuild) can give it partners where it can free a neighbour of its level, which its dry run shows';
        const beside = !(runs.mergeThreshold >= 2)
          ? `below a merge threshold of 2 no merge lands, so neither clearing what stands beside it nor a rebuild gives it a partner`
          : sides.length === 0
            ? `nothing quarantined or held beside it, so ${rebuild}`
            : `${sides.join('; ')}; if it is still listed after that, ${rebuild}`;
        console.log(`  stranded L${s.level} ${s.id}: ${s.tokens} tokens, ${beside}`);
      }
      if (preview) {
        const reading = previewAs === '--carry-preview=drain' ? 'as a drain reads the store' : 'as the resident\'s own merge check reads the store';
        if (preview.steps === null) {
          console.log('  carry preview: not made:');
          for (const line of preview.error.split('\n')) console.log(`    ${line}`);
        } else {
          const carries = preview.steps.filter((step) => step.kind === 'carry').length;
          console.log(`  carry preview (${reading}): ${carries} carr${carries === 1 ? 'y' : 'ies'}, ${preview.steps.length - carries} merge(s), in order`);
          if (preview.chunksWaiting) {
            console.log(`    provisional: ${preview.chunksWaiting} chunk(s) wait for compression, and a drain lands their L1s before it carries or merges; ` +
              'where one lands beside a summary listed below, the steps from there differ. Preview again once they have landed.');
          }
          for (const step of preview.steps) {
            console.log(step.kind === 'carry'
              ? `    carry ${step.id}: L${step.fromLevel} to L${step.toLevel}, no model call (as ${step.as})`
              : `    merge to L${step.level}: ${step.sourceIds.join(', ')} (${step.sourceTokens} source tokens` +
                `${step.unwritten ? `, not counting ${step.unwritten} source(s) a merge above writes` : ''}` +
                `${step.alreadyQueued ? '; already queued' : ''}; as ${step.as})`);
          }
        }
      }
      for (const v of violations) {
        console.log(`  L${v.level} ${v.id}: ${v.leafCount} leaves ${v.span.first}..${v.span.last}, ` +
          `${v.holes} hole(s) e.g. ${v.holeSample.join(',')}` +
          `${v.holeOwners.length ? ` owned by ${v.holeOwners.join(',')}` : ''}`);
      }
    }
    process.exitCode = violations.length > 0 ? 2 : 0;
  } finally {
    manager.close();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
