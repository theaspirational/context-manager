- **A merge request the provider rejected isn't sent again unchanged** (#558).
  A merge rejected as too long, invalid, unsafe or unsupported was retried up to
  `mergeAttemptLimit` times, also where no history was left to cut and each
  retry was the same request. Such an attempt now counts without a call, so the
  merge reaches its last attempt, or quarantine, without paying for the repeats.
  A retry that differs (less history, the sources alone, another model or token
  limit) is still sent, and so is one after a network error, or the first after
  a restart. A record's `attempts` (`getMergeQuarantineStatus()`) includes the
  attempts not sent, and the compression log has an entry with `sends: 0` for
  each.
