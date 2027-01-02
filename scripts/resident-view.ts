import { JsStore } from '@animalabs/chronicle';
import type { StoredMessage, SummaryEntry } from '../src/index.js';
import { loadedChunkRecords, settleStoredSummaries } from '../src/strategies/settle-summaries.js';

/**
 * Whether agent-framework hides this message from the agent, by the marks it
 * leaves in the metadata (its residentViewFilter): a message of a tuned-out
 * channel, one a suppress rule took, another agent's stored context
 * injection, or an old reasoning-loss notice.
 */
function markedHidden({ metadata }: Pick<StoredMessage, 'metadata'>, agent: string | undefined): boolean {
  const stamp = (metadata ?? {}) as {
    tuneOut?: unknown; suppressed?: { rule?: unknown } | null; contextInjection?: Record<string, unknown> | null; kind?: unknown; system?: unknown;
  };
  if (stamp.tuneOut || typeof stamp.suppressed?.rule === 'string') return true;
  if (stamp.kind === 'reasoning-loss' && stamp.system === true) return true;
  // Only a whole mark makes a row an injection to agent-framework (storedInjectionMarkOf).
  const mark = stamp.contextInjection ?? {};
  const part = mark.part as number, parts = mark.parts as number;
  const injection = ['agent', 'namespace', 'contentHash'].every((key) => typeof mark[key] === 'string') &&
    Number.isInteger(part) && Number.isInteger(parts) && part >= 0 && part < parts;
  return injection && agent !== undefined && mark.agent !== agent;
}

/**
 * The viewFilter the topology scripts open a store with. It leaves out the
 * messages marked as hidden that no chunk record or L1 owns: the agent's
 * start never chunks those, so they are no hole. One that a record or L1 owns,
 * as the loader keeps them, stays in, so the audit counts what
 * repair-topology's plan counts.
 */
export function withoutHiddenUnowned(storePath: string, namespace: string | undefined): (message: Pick<StoredMessage, 'id' | 'metadata'>) => boolean {
  const owned = new Set<string>();
  const store = JsStore.open({ path: storePath });
  try {
    const ns = namespace ?? 'default';
    const records = loadedChunkRecords(store.getStateJson(`${ns}/autobio:chunks`));
    const stored: unknown = store.getStateJson(`${ns}/autobio:summaries`);
    const { summaries } = settleStoredSummaries<SummaryEntry>(Array.isArray(stored) ? stored : [], records);
    for (const { sourceIds } of [...records, ...summaries.filter((summary) => summary.level === 1)]) for (const id of sourceIds) owned.add(id);
  } finally {
    store.close();
  }
  const agent = namespace?.replace(/^agents\//, '');
  return (message) => owned.has(message.id) || !markedHidden(message, agent);
}

export function hiddenLine(hidden: number): string {
  return `left out ${hidden} message(s) no chunk owns whose metadata says agent-framework hides them from this agent. ` +
    'Not checked: whether an open that sees them (drain-autobiographical, or a host with no viewFilter) finds a hole there';
}
