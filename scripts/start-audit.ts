import type { JsStore } from '@animalabs/chronicle';
import { AutobiographicalStrategy, ContextManager, type StoredMessage, type TopologyViolation } from '../src/index.js';
import { chunkingLine, type ChunkingConfig } from './run-flags.js';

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

/** Cuts the chunks a start would, in memory, and keeps what the load's audit finds, unlogged. */
class StartAuditStrategy extends AutobiographicalStrategy {
  found: TopologyViolation[] = [];
  protected override get auditsFrontier(): boolean {
    return true;
  }
  protected override assertStoreTopology(messages: ReadonlyArray<{ id: string }>): void {
    this.found = this.auditStoreTopology(messages);
  }
  /** Whether the load took the chunk records for orphaned: a start then halts compression and chunks nothing. */
  get halted(): boolean {
    return this.chunkRecordsOrphaned;
  }
}

export interface StartAudit {
  /** The summaries a start would find crossed. */
  violations: TopologyViolation[];
  /** How many messages of the window the agent doesn't see, by markedHidden. */
  hidden: number;
  /** Why the messages no record owns weren't checked; unset when they were. */
  error?: string;
}

const HALTED = 'most chunk records hold no message the agent sees, so a start of the store as it is now halts compression and chunks nothing. ' +
  'If the store had no chunk records before, this run wrote them: open an untouched copy as the resident does to see what its start finds';

/**
 * What the topology audit of the agent's next start would find: over the
 * messages the agent sees, the chunks a start with these settings would cut
 * from those no record owns counted as owned (#385). It records none of them.
 * `store` must have been opened audit-only before, so that what a load
 * repairs or migrates is done.
 */
export async function auditAsStart(store: JsStore, namespace: string | undefined, chunking: ChunkingConfig): Promise<StartAudit> {
  const agent = namespace?.replace(/^agents\//, '');
  const strategy = new StartAuditStrategy({ adaptiveResolution: true, hierarchical: true, autoTickOnNewMessage: false, auditOnly: true, ...chunking });
  const manager = await ContextManager.open({
    store, strategy, ...(namespace ? { namespace } : {}),
    membrane: { complete: async () => ({ content: [] }) } as never,
    viewFilter: (message) => !markedHidden(message, agent),
  });
  try {
    return {
      violations: strategy.found, hidden: manager.getPresentedMessages().filter((message) => markedHidden(message, agent)).length,
      ...(strategy.halted ? { error: HALTED } : {}),
    };
  } finally {
    manager.close();
  }
}

/** What the start check read, and what it can't know. */
export function startCheckLine(chunking: ChunkingConfig, { hidden, error }: StartAudit): string {
  if (error !== undefined) return `what the next start would chunk: not checked: ${error}`;
  return chunkingLine(chunking) +
    (hidden > 0 ? `; it left out ${hidden} message(s) whose metadata says agent-framework hides them from this agent, ` +
      'so an open that sees them (drain-autobiographical, or a host with no viewFilter) wasn\'t checked' : '');
}

export function violationLine(v: TopologyViolation): string {
  return `L${v.level} ${v.id}: ${v.leafCount} leaves ${v.span.first}..${v.span.last}, ${v.holes} hole(s) e.g. ${v.holeSample.join(',')}` +
    `${v.holeOwners.length ? ` owned by ${v.holeOwners.join(',')}` : ''}`;
}
