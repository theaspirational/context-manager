- **Hosts:** context-manager accepts `@animalabs/chronicle` `^0.8.0 || ^0.9.0`
  (was `^0.6.0 || ^0.7.0 || ^0.8.0 || ^0.9.0`). On chronicle 0.6 and 0.7, one
  failed fsync of the store's log made every later sync fail until the store
  was reopened, so `acceptRound` threw at every round even after the disk had
  recovered (#384). From 0.8, each later sync, and each later write but a
  blob's, tries again, so rounds are accepted on the same manager once the
  disk recovers.
  **Who needs to act:** a host whose own chronicle is 0.6 or 0.7, or whose
  lockfile holds one of them for context-manager.
  **Migration:** take chronicle 0.8 or 0.9, and open any store you pass to
  context-manager with it. A store handle from 0.6 isn't supported any more:
  opening a manager on a store that already has its states fails there with
  `State already exists`. A handle from 0.7 still opens, and still needs the
  reopen. While the disk keeps failing, chronicle refuses each write but a
  blob's, so `addMessage` throws `DurabilityLostError` too, where 0.6 and 0.7
  could still take the message without syncing it. See the breaking changes in
  [0.8.0's](https://github.com/anima-research/chronicle/releases/tag/v0.8.0) and
  [0.9.0's](https://github.com/anima-research/chronicle/releases/tag/v0.9.0)
  releases.
  **Unchanged:** a host already on chronicle 0.8 or 0.9. Stores that 0.6 or 0.7
  wrote open as they are.
