import { createHash } from 'node:crypto';
import type { ContentBlock } from '@animalabs/membrane';
import type { ObservedCacheWireReceipt } from '../../src/adaptive/kv-unified-receipts.js';

type Message = { participant: string; content: ContentBlock[]; cacheBreakpoint?: boolean };
type Item = Record<string, unknown>;

/** JSON with its keys sorted, the form membrane measures a request in. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * A model of the wire receipt for these messages on OpenAI Responses from
 * GPT-5.6 on, once membrane names where the marks went (antra-tess/membrane#315;
 * the releases this package installs don't). It doesn't call membrane: the
 * offsets follow its measure, and the hashes are stand-ins, which kv-unified
 * doesn't compare with anything. A text, tool call or tool result
 * is an input item, a message's mark is on its last one, and one on an
 * assistant item or a tool call goes to the last earlier item that isn't
 * either. A mark with no such item isn't sent, so the receipt leaves it out.
 * No tool output here may be empty: one can't hold a mark either.
 * `carriers` names, for each entry, the message that carries its mark.
 */
export function responsesReceipt(
  messages: readonly Message[],
  assistant: string,
): { receipt: Omit<ObservedCacheWireReceipt, 'acceptedAt'>; carriers: number[] } {
  const items: Item[] = [];
  const from: number[] = [];
  messages.forEach((message, index) => {
    const isAssistant = message.participant === assistant;
    for (const block of message.content) {
      if (block.type === 'text') {
        const part = { type: isAssistant ? 'output_text' : 'input_text', text: block.text };
        const last = items.at(-1);
        if (from.at(-1) === index && last?.type === 'message') (last.content as unknown[]).push(part);
        else items.push({ type: 'message', role: isAssistant ? 'assistant' : 'user', content: [part] });
      } else if (block.type === 'tool_use') {
        items.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input) });
      } else if (block.type === 'tool_result') {
        items.push({ type: 'function_call_output', call_id: block.toolUseId, output: typeof block.content === 'string' ? block.content : JSON.stringify(block.content) });
      } else if (block.type === 'thinking') {
        continue; // has no form on Responses
      } else {
        throw new Error(`responsesReceipt: no ${block.type} block here`);
      }
      from[items.length - 1] = index;
    }
    // Of a message that sends nothing, on the last item without a mark.
    const target = message.cacheBreakpoint ? items.filter((item) => !item.cache_control).at(-1) : undefined;
    if (target) target.cache_control = { type: 'ephemeral' };
  });

  const ends: Array<{ prefixHash: string; estimatedOffset: number }> = [];
  let json = '';
  for (const item of items) {
    json += stable(item);
    ends.push({ prefixHash: createHash('sha256').update(json).digest('hex'), estimatedOffset: Math.ceil(json.length / 4) });
  }
  const markers: ObservedCacheWireReceipt['markers'] = [];
  const carriers: number[] = [];
  items.forEach((item, i) => {
    if (!item.cache_control) return;
    let at = i;
    while (at >= 0 && (items[at]!.type === 'function_call' || items[at]!.role === 'assistant')) at--;
    if (at < 0) return;
    markers.push({ ordinal: markers.length, ...ends[i]!, ...(at === i ? {} : { movedTo: ends[at]! }) });
    carriers.push(from[at]!);
  });
  return { receipt: { requestHash: ends.at(-1)?.prefixHash ?? '', markers }, carriers };
}
