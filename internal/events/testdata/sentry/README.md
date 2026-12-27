# Record the grouping comparison

Run `python3 record.py` in this directory with Docker and the image pinned in `run.sh` available. The offline judge runs Sentry's normalizer and grouping strategies. Each pair starts independent of all others. `go test ./internal/events -run TestSentryGrouping` checks whether the two events share any fingerprint, their contributing variants, titles and culprits.

| Accepted difference | Reason |
| --- | --- |
| Digest bytes | Failsafe retains its length-delimited SDK fingerprint encoding across upgrades. Only equality matters. |
| Native demangling outside the corpus | Native symbol processing belongs to section 7. |
| `exception group`, first title | The offline judge computes the title before grouping sets `main_exception_id`. Use the single distinct cause A instead of the wrapper, as in Sentry after grouping. |

