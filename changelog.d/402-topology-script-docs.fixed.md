- The doc comments of `repair-topology` and of `RepairOptions.mode` now send
  the drain that follows a rebuild to a copy of the stopped store, as the
  drain's own header does. The headers of `audit-topology` and
  `repair-topology` now say more of what exits 1 (#402). No behaviour changes.
