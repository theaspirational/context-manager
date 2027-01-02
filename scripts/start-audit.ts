import type { JsStore } from '@animalabs/chronicle';
import { AutobiographicalStrategy, ContextManager, type AutobiographicalConfig, type StoredMessage, type TopologyViolation } from '../src/index.js';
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

/** The `viewFilter` agent-framework opens this namespace's agent with, as far as markedHidden reads its marks. */
export function agentView(namespace: string | undefined): (message: StoredMessage) => boolean {
  const agent = namespace?.replace(/^agents\//, '');
  return (message) => !markedHidden(message, agent);
}

/** Cuts the chunks a start would, in memory, and keeps what the load's audit finds, unlogged. */
class StartAuditStrategy extends AutobiographicalStrategy {
  found: TopologyViolation[] = [];
  /** The summaries, and the chunks waiting for compression, with a message inside that no record owns and a start would chunk, now or once more follow: a line each. */
  overUnowned: string[] = [];
  private unowned: StoredMessage[] = [];
  protected override get auditsFrontier(): boolean {
    return true;
  }
  protected override getCompressibleMessages(...args: Parameters<AutobiographicalStrategy['getCompressibleMessages']>): StoredMessage[] {
    const messages = super.getCompressibleMessages(...args);
    // With the owned messages left out, this is what the chunker reads.
    if (args[1]) this.unowned = messages;
    return messages;
  }
  protected override assertStoreTopology(messages: ReadonlyArray<{ id: string }>): void {
    this.found = this.auditStoreTopology(messages);
    const at = new Map(messages.map((message, i) => [message.id, i] as const));
    // The last messages too few to close a chunk count as one here only: a start doesn't cut it yet, so `found` leaves it out.
    const chunked = new Set(this.chunks.flatMap((chunk) => chunk.messages.map((m) => m.id)));
    const rest = this.unowned.filter((m) => !chunked.has(m.id));
    const closed = this.chunks;
    if (rest.length > 0) this.chunks = [...closed, { index: closed.length, startIndex: -1, endIndex: -1, messages: rest, tokens: 0, compressed: false }];
    const crossed = this.auditStoreTopology(messages);
    // An audit-only open records no chunk it cuts.
    const cut = this.chunks.filter((chunk) => chunk.recordId === undefined).flatMap((chunk) => chunk.messages.map((m) => at.get(m.id)!));
    const inside = (first: string, last: string): number => cut.filter((i) => i > at.get(first)! && i < at.get(last)!).length;
    this.overUnowned = crossed.filter(({ span }) => inside(span.first, span.last) > 0).map(violationLine);
    for (const { recordId, compressed, messages: rows } of this.chunks) {
      if (recordId === undefined || compressed) continue;
      const first = rows[0]!.id, last = rows.at(-1)!.id, holes = inside(first, last);
      if (holes > 0) this.overUnowned.push(`waiting chunk ${recordId}: ${rows.length} messages ${first}..${last}, ${holes} hole(s)`);
    }
    this.chunks = closed;
  }
  /** Whether the load took the chunk records for orphaned: a start then halts compression and chunks nothing. */
  get halted(): boolean {
    return this.chunkRecordsOrphaned;
  }
}

export interface StartAudit {
  /** The summaries a start would find crossed. */
  violations: TopologyViolation[];
  /** What stands over messages no chunk record owns yet: StartAuditStrategy.overUnowned. */
  overUnowned?: string[];
  /** How many messages of the window the agent doesn't see, by markedHidden. */
  hidden: number;
  /** Why the messages no record owns weren't checked; unset when they were. */
  error?: string;
}

const HALTS = 'most chunk records hold no message the agent sees, so a start of the store as it is now halts compression and chunks nothing';
const HALTED = `${HALTS}. ` +
  'If the store had no chunk records before, this run wrote them: open an untouched copy as the resident does to see what its start finds';

/**
 * What the topology audit of the agent's next start would find: over the
 * messages the agent sees, the chunks a start with these settings would cut
 * from those no record owns counted as owned (#385). It records none of them.
 * `store` must have been opened audit-only before, so that what a load
 * repairs or migrates is done.
 */
export function auditAsStart(store: JsStore, namespace: string | undefined, chunking: ChunkingConfig): Promise<StartAudit> {
  return auditWith({ store }, namespace, { adaptiveResolution: true, hierarchical: true, ...chunking });
}

async function auditWith(from: { store: JsStore } | { path: string }, namespace: string | undefined, settings: Partial<AutobiographicalConfig>): Promise<StartAudit> {
  const strategy = new StartAuditStrategy({ ...settings, autoTickOnNewMessage: false, auditOnly: true });
  const viewFilter = agentView(namespace);
  const manager = await ContextManager.open({
    ...from, strategy, viewFilter, ...(namespace ? { namespace } : {}),
    membrane: { complete: async () => ({ content: [] }) } as never,
  });
  try {
    return {
      violations: strategy.found, overUnowned: strategy.overUnowned,
      hidden: manager.getPresentedMessages().filter((message) => !viewFilter(message)).length,
      ...(strategy.halted ? { error: HALTED } : {}),
    };
  } finally {
    manager.close();
  }
}

export function leftOutLine(hidden: number, namespace: string): string {
  return `left out ${hidden} message(s) whose metadata says agent-framework hides them from ${namespace}. ` +
    'The store doesn\'t say what a viewFilter of the host\'s own hides';
}

/**
 * For a script that compresses a store: call it before the open that does,
 * with the settings of that open, which must use agentView. It says on
 * stderr what that view leaves out, and returns why the script must not go
 * on, if it must not (#611): the store doesn't say what a `viewFilter` of
 * the host's own hides, and an open that sees such messages refuses the
 * store or, once rows are presented, drops the summaries over them, and
 * compressing a chunk over them leaves such a summary. It opens the store
 * audit-only, which writes no more than `auditOnly` says.
 */
export async function checkBeforeCompressing(path: string, namespace: string, settings: Partial<AutobiographicalConfig>): Promise<{ hidden: number; stop?: string }> {
  const { overUnowned = [], hidden, error } = await auditWith({ path }, namespace, settings);
  console.error(`${leftOutLine(hidden, namespace)}: if this host has one, stop this run, or what it hides can be summarized into the agent's memory`);
  if (error !== undefined) return { hidden, stop: HALTS };
  if (overUnowned.length === 0) return { hidden };
  return {
    hidden,
    stop: 'these stand over messages no chunk record owns, and compressing here would chunk those messages or send them as context:\n' +
      overUnowned.map((line) => `  ${line}\n`).join('') +
      'If a viewFilter of the host\'s own hides those messages from the agent, they are no damage: leave the compression to the agent itself. ' +
      'If not, the header of scripts/repair-topology.ts says how to repair the store, except for messages still too few to fill a chunk, which it can\'t see',
  };
}

/** What the start check read, and what it can't know. */
export function startCheckLine(chunking: ChunkingConfig, { hidden, error }: StartAudit): string {
  if (error !== undefined) return `what the next start would chunk: not checked: ${error}`;
  return chunkingLine(chunking) +
    (hidden > 0 ? `; it left out ${hidden} message(s) whose metadata says agent-framework hides them from this agent, ` +
      'so an open that sees them (a host with no viewFilter, say) wasn\'t checked' : '');
}

export function violationLine(v: TopologyViolation): string {
  return `L${v.level} ${v.id}: ${v.leafCount} leaves ${v.span.first}..${v.span.last}, ${v.holes} hole(s) e.g. ${v.holeSample.join(',')}` +
    `${v.holeOwners.length ? ` owned by ${v.holeOwners.join(',')}` : ''}`;
}
