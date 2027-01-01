import type { JsStore } from '@animalabs/chronicle';

export interface StoreBranchGeneration {
  name: string;
  /** Chronicle's id of the branch: one deleted and made again under its name has another. */
  id: string;
  generation: number;
}

const branchGenerations = new WeakMap<JsStore, StoreBranchGeneration>();

/**
 * Observe direct/non-manager switches without advancing ordinary same-branch
 * opens. A branch deleted and made again under its name directly in Chronicle
 * is another branch, so it starts a new generation too.
 */
export function observeStoreBranch(store: JsStore): StoreBranchGeneration {
  // One reconciliation read handles an ordinary nested switch/back. A host
  // hook that keeps changing the observation cannot be trusted indefinitely.
  for (let attempt = 0; attempt < 2; attempt++) {
    const previous = branchGenerations.get(store);
    const { name, id } = store.currentBranch();
    const reentered = branchGenerations.get(store);
    if (reentered !== previous && reentered) {
      // The outer name may have been captured before the nested hook moved
      // the store again, even when it matches the nested record. Read again.
      continue;
    }
    if (previous?.name === name && previous.id === id) return previous;
    const current = { name, id, generation: (previous?.generation ?? -1) + 1 };
    branchGenerations.set(store, current);
    return current;
  }
  throw new Error('Store branch observation did not stabilize after reentry');
}
/** Record every ContextManager switch, including away-and-back and same-name calls. */
export function markStoreBranchSwitch(store: JsStore): StoreBranchGeneration {
  const previous = branchGenerations.get(store);
  const { name, id } = store.currentBranch();
  const reentered = branchGenerations.get(store);
  if (reentered !== previous && reentered) return observeStoreBranch(store);
  const current = { name, id, generation: (previous?.generation ?? -1) + 1 };
  branchGenerations.set(store, current);
  return current;
}
