# Record the grouping comparison

Run `python3 record.py` in this directory with Docker and the image pinned in `run.sh` available. The offline judge runs Sentry's normalizer and grouping strategies. Each pair starts independent of all others. `go test ./internal/events -run TestSentryGrouping` checks whether the two events share any fingerprint, their contributing variants, titles and culprits.

| Accepted difference | Reason |
| --- | --- |
| Digest bytes | Failsafe retains its length-delimited SDK fingerprint encoding across upgrades. Only equality matters. |
| Native demangling outside the corpus | Native symbol processing belongs to section 7. |

No recorded pair needs an exception. The judge materializes titles after grouping, as `EventManager` does for issue metadata. The earlier offline judge computed them before grouping, so it missed the main cause of an exception group.
