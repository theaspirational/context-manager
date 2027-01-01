/**
 * Where `ContextManager.compile` puts message-position injections
 * (`beforeUser` and `afterUser`) among the messages it sends. kv-unified places
 * them in the prefixes it compares by the same rule, so both read it here.
 */

/** The participant an injection is sent under. */
export function injectionParticipant(namespace: string): string {
  return `system_context:${namespace}`;
}

/** The index of the last user message, or -1 when there is none.
 *  `beforeUser` injections go before it and `afterUser` ones after it; with
 *  none, both go at the end, in that order. */
export function lastUserMessageIndex(messages: ReadonlyArray<{ participant: string }>): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.participant.toLowerCase() === 'user') return i;
  }
  return -1;
}
