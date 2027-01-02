// Read only a disposable store copy. Export timing/boundary/cost metadata, no prose.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [runtime, storePath, recipePath, output] = process.argv.slice(2);
if (!output) throw new Error('usage: runtime store-copy recipe output');
if (fs.existsSync(output)) throw new Error('refusing to overwrite replay metadata');
const load = (relative) => import(pathToFileURL(path.join(runtime, relative)).href);
const { ContextManager } = await load('context-manager/src/context-manager.ts');
const { AutobiographicalStrategy } = await load('context-manager/src/strategies/autobiographical.ts');
const { buildFrameworkStrategy } = await load('forking-knowledge-miner/src/framework-strategy.ts');
const { validateRecipe } = await load('forking-knowledge-miner/src/recipe.ts');
const recipe = validateRecipe(JSON.parse(fs.readFileSync(recipePath, 'utf8')));
const configured = buildFrameworkStrategy(recipe, recipe.agent.model, 'America/Los_Angeles');
const strategy = new AutobiographicalStrategy(configured.config);
const manager = await ContextManager.open({ path: storePath, strategy, namespace: 'agents/Sill' });
try {
  const view = manager.strategyMessageView();
  // A dry load: applies the calibration decision without writing a calibration record.
  strategy.loadCalibration(view, { dryRun: true });
  const messages = view.getAll();
  const estimates = strategy.postStripEstimates(view);
  const { maxMessageTokens, recentWindowTokens } = strategy.config;
  const headEnd = strategy.getHeadWindowEnd(view);
  // The replay counts the recent window in tokens at every prefix. Where the
  // strategy starts it later, after its last chunk (anchorRecentToCoverage), the
  // store doesn't say at which prefixes it did, so there is no replay to export.
  const recentStart = strategy.getRecentWindowStart(view);
  const windowTokens = estimates.slice(recentStart).reduce((sum, tokens) => sum + tokens, 0);
  if (recentStart > headEnd && windowTokens + estimates[recentStart - 1] <= recentWindowTokens) {
    // A window of 0 held after emptied messages can't go lower, but 1 isn't held.
    const setting = windowTokens > 0 ? `below ${windowTokens}` : 'to 1';
    throw new Error(`the strategy holds this store's recent window at its last chunk, at ${windowTokens} tokens of ` +
      `the ${recentWindowTokens} in recentWindowTokens, which the replay can't follow: capture and export it with a ` +
      `recipe that sets recentWindowTokens ${setting}`);
  }
  // One bound per message, as a select reads overlapping pins.
  const bounds = strategy.resolvedPinBounds(messages);
  const isRaw = (bound) => bound !== undefined && AutobiographicalStrategy.isRawPinBound(bound);
  const metadata = messages.map((message, index) => ({
    id: message.id, index, timestamp: message.timestamp.getTime(),
    // Uncut, as the recent window is measured, and the raw cost a select gives
    // the solver, with what maxMessageTokens cuts priced as it is sent.
    postStripTokens: estimates[index],
    rawTokens: estimates[index] + strategy.cappedForSend(view, message, maxMessageTokens).extra,
    toolResult: strategy.hasToolResult(message),
    salience: AutobiographicalStrategy.staticSalience(message),
    pinned: isRaw(bounds.get(index)),
    pinLevel: isRaw(bounds.get(index)) ? undefined : bounds.get(index)?.level,
    pinMaxLevel: isRaw(bounds.get(index)) ? undefined : bounds.get(index)?.maxLevel,
  }));
  fs.writeFileSync(output, JSON.stringify({
    headStart: strategy.getHeadWindowStartIndex(view), headEnd,
    recentWindowTokens, maxMessageTokens, messages: metadata,
  }));
  console.log(JSON.stringify({ messages: metadata.length, first: metadata[0], last: metadata.at(-1), output }));
} finally { await manager.close(); }
