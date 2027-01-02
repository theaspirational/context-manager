import { type AutobiographicalStrategy, type ContextManager, type MessageStoreView, type StoredMessage } from '../src/index.js';

/**
 * The view the topology scripts open a store through. A store doesn't hold the
 * viewFilter its resident runs with, and a message the filter hides never gets
 * a chunk record. The ones agent-framework hides from a resident say so in
 * their metadata, and this leaves out the same ones (its residentViewFilter):
 * messages of a tuned-out channel, those a suppress rule took, other agents'
 * stored context injections, and its old reasoning-loss notices. What another
 * host's filter hides can't be told from the store (mayBeHidden).
 */
export function residentView(namespace: string | undefined): (message: Pick<StoredMessage, 'metadata'>) => boolean {
  const agent = namespace?.replace(/^agents\//, '');
  return ({ metadata }) => {
    const stamp = (metadata ?? {}) as {
      tuneOut?: unknown; suppressed?: { rule?: unknown } | null; contextInjection?: Record<string, unknown> | null; kind?: unknown; system?: unknown;
    };
    if (stamp.tuneOut || typeof stamp.suppressed?.rule === 'string') return false;
    if (stamp.kind === 'reasoning-loss' && stamp.system === true) return false;
    // Only a whole mark makes a row an injection to agent-framework (storedInjectionMarkOf).
    const mark = stamp.contextInjection ?? {};
    const part = mark.part as number, parts = mark.parts as number;
    const injection = ['agent', 'namespace', 'contentHash'].every((key) => typeof mark[key] === 'string') &&
      Number.isInteger(part) && Number.isInteger(parts) && part >= 0 && part < parts;
    return !injection || agent === undefined || mark.agent === agent;
  };
}

/** How many of the store's messages residentView leaves out. */
export function countHidden(manager: ContextManager, namespace: string | undefined): number {
  const shown = residentView(namespace);
  return manager.getAllMessages().filter((message) => !shown(message)).length;
}

export function hiddenLine(hidden: number): string {
  return `left out ${hidden} message(s) whose metadata says agent-framework hides them from this agent (tuned out, suppressed, ` +
    'another agent\'s injection, or an old reasoning-loss notice), which drain-autobiographical doesn\'t leave out; the store doesn\'t say what another viewFilter hides, or whether the agent runs with none';
}

export const MAY_BE_HIDDEN = 'no chunk owns these messages: no damage if the agent\'s own viewFilter hides them, which the store doesn\'t say';

/**
 * The ids of the violations whose holes are only messages no chunk record or L1
 * owns, which a viewFilter unknown here may hide. The open strategy has let go
 * of the chunks its load's audit cut, so a second audit names the others alone.
 */
export function mayBeHidden(strategy: AutobiographicalStrategy): Set<string> {
  const ids = new Set(strategy.getTopologyViolations().map((violation) => violation.id));
  if (ids.size === 0) return ids;
  const { hostContext } = strategy as unknown as { hostContext: { messageStore: MessageStoreView } };
  for (const owned of strategy.auditStoreTopology(hostContext.messageStore.getAll())) ids.delete(owned.id);
  return ids;
}
