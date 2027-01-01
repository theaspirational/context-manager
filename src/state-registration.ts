import type { JsStore } from '@animalabs/chronicle';

/**
 * Whether `error`, thrown by a slot's registration, is Chronicle's answer that
 * the slot already exists.
 *
 * Chronicle answers a duplicate registration by id alone, whatever strategy or
 * cadence the slot was first registered with. Every registration in this
 * package treats that as the slot being registered already, and nothing else:
 * an I/O failure, a closed store or a malformed id propagates to the caller.
 */
export function isStateExists(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === 'StateExists';
}

/**
 * Register a Chronicle state slot, keeping it as it is if it already exists.
 * Any other registration failure propagates. Returns whether this call
 * registered the slot.
 */
export function registerStateIfAbsent(
  store: JsStore,
  registration: Parameters<JsStore['registerState']>[0],
): boolean {
  try {
    store.registerState(registration);
    return true;
  } catch (error) {
    if (isStateExists(error)) return false;
    throw error;
  }
}
