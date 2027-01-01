- A branch deleted and made again under its name directly in Chronicle, while
  a manager has the store open, counts as another branch (#399).
  - A compression or merge begun on the old branch writes nothing to the new
    one. Before, its summary could land on a branch that never had the
    messages.
  - `AutobiographicalStrategy` refuses to work from the state it loaded on the
    old branch until the manager initializes it again
    (`setStrategy(getStrategy())` or `switchBranch()`), as it does after any
    other switch made directly in Chronicle.
  - `WindowedPassthroughStrategy` reads the new branch's anchor rather than
    keeping the old one's.
