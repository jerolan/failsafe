# Feature map

This file is the only record of progress. The reference for what to build is GlitchTip 7.0.0 ([backend](https://gitlab.com/glitchtip/glitchtip-backend/-/tree/v7.0.0), [frontend](https://gitlab.com/glitchtip/glitchtip-frontend/-/tree/v7.0.0)).

The current behavior of Sentry decides how each feature behaves. Where it differs from GlitchTip, follow Sentry and record the difference in the [reference test](../e2e/tests/reference.spec.ts).

| Stage | Sections | Spec |
| --- | --- | --- |
| Parity with GlitchTip | 1 to 7, in order | [#494](https://github.com/jerolan/failsafe/issues/494) |
| Beyond GlitchTip, toward Sentry | 8 | A new spec, after parity |

## Increment loop

1. Take the row that is `in progress`. If there is none, take the first open ticket of the current increment that has no open blockers, and mark its rows `in progress`. If the increment has no tickets, take the first `pending` row, and create the tickets of its section under #494.
2. Read how GlitchTip and Sentry behave. Implement the feature.
3. Prove it with an automated test against the running image, with a real SDK or a browser.
4. Mark the row `verified` and link the test. Push to `main`.
5. When the verified rows make a usable increment, deploy it, check the live service, and mark them `published`.

`main` must always be deployable. To pause, finish or revert the current step and push. To resume, read this file and `git log`.

**Stop and ask before you** delete data, increase cost, change DNS, change another application, or make a product decision that this map does not cover.

**Keep this file short.** One row per feature. Proof is a test link, not a document. Edge cases belong in tests.

## 1. Errors: first increment

| Feature | Status | Test |
| --- | --- | --- |
| Start on an empty PostgreSQL database and migrate automatically | published | [startup](../e2e/tests/startup.spec.ts) |
| First-run setup, password login, and logout | published | [access](../e2e/tests/access.spec.ts) |
| Create projects and get a DSN | published | [projects](../e2e/tests/projects.spec.ts) |
| Receive error events from Sentry SDKs | published | [ingest](../e2e/tests/ingest.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Accept and discard telemetry that is not supported yet | published | [telemetry](../e2e/tests/telemetry.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Group events into issues | published | [rules](../internal/events/payload_test.go), [issues](../e2e/tests/issues.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Find issues by status, project, environment, time, and text | published | [search](../e2e/tests/search.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Read an issue: stack trace, breadcrumbs, tags, context, and request | published | [event](../e2e/tests/event.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Resolve, ignore, and reopen issues, and detect regressions | published | [status](../e2e/tests/status.spec.ts) |
| API tokens for `sentry-cli` | published | [releases](../e2e/tests/releases.spec.ts) |
| Create releases with `sentry-cli` | published | [releases](../e2e/tests/releases.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Create releases from events, and delete the unused ones | published | [releases](../e2e/tests/releases.spec.ts), [retention](../e2e/tests/retention.spec.ts) |
| Upload source maps and show original source | published | [source maps](../e2e/tests/sourcemaps.spec.ts), [places](../internal/sourcemaps/sourcemaps_test.go), [reference](../e2e/tests/reference.spec.ts) |
| Alert rules by webhook | published | [alerts](../e2e/tests/alerts.spec.ts), [addresses](../internal/alerts/network_test.go) |
| Alert rules by email | published | [email](../e2e/tests/email.spec.ts), [messages](../internal/email/email_test.go), [settings](../internal/config/config_test.go) |
| Delete expired data automatically | published | [retention](../e2e/tests/retention.spec.ts), [settings](../internal/config/config_test.go) |

## 2. Errors: complete

| Feature | Status | Test |
| --- | --- | --- |
| Group errors by their stack trace, as in Sentry | published | [rules](../internal/events/payload_test.go), [issues](../e2e/tests/issues.spec.ts), [upgrade](../e2e/tests/startup.spec.ts) |
| Merge, unmerge, and delete issues | published | [moves](../e2e/tests/moves.spec.ts) |
| Issue details: all tags, all events, event JSON, raw stack trace, and short ID | published | [details](../e2e/tests/details.spec.ts) |
| Event trend in the issue list | published | [trends](../e2e/tests/trends.spec.ts) |
| Resolve an issue in a release | published | [resolution](../e2e/tests/resolution.spec.ts) |
| Rename and delete projects, and manage several DSNs | published | [projects](../e2e/tests/projects.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Issue comments | published | [comments](../e2e/tests/comments.spec.ts) |
| User feedback and the crash-report dialog | published | [feedback](../e2e/tests/feedback.spec.ts) |
| Content Security Policy reports | published | [reports](../e2e/tests/csp.spec.ts) |
| Scrub personal data and hide IP addresses | published | [settings](../e2e/tests/projects.spec.ts), [rules](../internal/privacy) |
| Project environments: show and hide | published | [test](../e2e/tests/environments.spec.ts) |
| Rate limits and event quotas | published | [limits](../e2e/tests/limits.spec.ts) |
| Usage statistics | published | [usage](../e2e/tests/trends.spec.ts) |
| Chat webhook formats for alerts | published | [chat](../e2e/tests/chat.spec.ts), [formats](../internal/alerts/chat_test.go) |
| Link stack frames to source code | published | [test](../e2e/tests/source-links.spec.ts) |
| Archive old events to external storage | published | [test](../e2e/tests/archive.spec.ts) |
| Deploys, commits, repositories, release files, and archived releases | published | [deploys](../e2e/tests/deploys.spec.ts), [files](../e2e/tests/sourcemaps.spec.ts) |
| Commits that belong to an issue | published | [commits](../e2e/tests/commits.spec.ts), [CLI](../e2e/tests/deploys.spec.ts) |

## 3. People and access

| Feature | Status | Test |
| --- | --- | --- |
| Registration and email confirmation | published | [registration](../e2e/tests/registration.spec.ts) |
| Password reset | published | [recovery](../e2e/tests/recovery.spec.ts) |
| Profile, several email addresses, and preferences | published | [profile](../e2e/tests/profile.spec.ts), [addresses](../e2e/tests/addresses.spec.ts), [notification-access](../e2e/tests/notification-access.spec.ts) |
| Create, edit, and delete several organizations | published | [organizations](../e2e/tests/organizations.spec.ts), [organization-isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts) |
| Invite members and assign roles | published | [members](../e2e/tests/members.spec.ts), [invitations](../e2e/tests/invitations.spec.ts) |
| Teams and project access | published | [teams](../e2e/tests/teams.spec.ts), [organization-isolation](../e2e/tests/organization-isolation.spec.ts) |
| Assign issues to members and teams | published | [assignment](../e2e/tests/assignment.spec.ts) |
| MFA: authenticator app, security key, and backup codes | published | [mfa](../e2e/tests/mfa.spec.ts), [keys](../e2e/tests/keys.spec.ts) |
| SSO: social login and OpenID Connect, for the instance and for one organization | published | [oidc](../e2e/tests/oidc.spec.ts), [social](../e2e/tests/social.spec.ts) |
| Notification preferences | published | [notification-access](../e2e/tests/notification-access.spec.ts) |
| Operator administration: users, organizations, and system information | published | [operator](../e2e/tests/operator.spec.ts) |

## 4. Performance

| Feature | Status | Test |
| --- | --- | --- |
| Receive transactions and spans | published | [performance](../e2e/tests/performance.spec.ts), [spans](../e2e/tests/spans.spec.ts) |
| Transaction groups with duration statistics | published | [performance](../e2e/tests/performance.spec.ts), [spans](../e2e/tests/spans.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts), [members](../e2e/tests/members.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Transaction and trace detail | published | [transaction](../e2e/tests/waterfall.spec.ts), [trace](../e2e/tests/trace.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts), [members](../e2e/tests/members.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Duration trend, slow queries, and N+1 queries | published | [performance](../e2e/tests/performance.spec.ts), [spans](../e2e/tests/spans.spec.ts), [findings](../e2e/tests/findings.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts) |

## 5. Logs

| Feature | Status | Test |
| --- | --- | --- |
| Receive logs from Sentry SDKs | published | [logs](../e2e/tests/logs.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts), [reference](../e2e/tests/reference.spec.ts), [log archive](../e2e/tests/log-archive.spec.ts), [S3](../e2e/tests/archive.spec.ts) |
| Receive OpenTelemetry data | published | [OTLP](../e2e/tests/otlp.spec.ts), [official exporters](../e2e/tests/otlp-exporters.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Search and filter logs, also by resource | published | [logs](../e2e/tests/logs.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [reference](../e2e/tests/reference.spec.ts), [aliases](../e2e/tests/log-aliases.spec.ts) |
| Log volume chart | published | [volume](../e2e/tests/log-volume.spec.ts), [logs](../e2e/tests/logs.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [reference](../e2e/tests/reference.spec.ts) |
| Archive old logs to external storage | published | [log archive](../e2e/tests/log-archive.spec.ts), [S3](../e2e/tests/archive.spec.ts) |

## 6. Uptime

| Feature | Status | Test |
| --- | --- | --- |
| HTTP and port monitors | published | [monitors](../e2e/tests/uptime.spec.ts), [dispatch](../e2e/tests/monitor-capacity.spec.ts), [retention](../e2e/tests/retention.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts) |
| Heartbeat monitors | published | [heartbeat](../e2e/tests/heartbeat.spec.ts), [alerts](../e2e/tests/alerts.spec.ts), [roles](../e2e/tests/members.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts) |
| Cron monitors | verified | [cron](../e2e/tests/cron.spec.ts), [mixed envelopes](../e2e/tests/telemetry.spec.ts), [alerts](../e2e/tests/alerts.spec.ts), [roles](../e2e/tests/members.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts) |
| Monitor history, charts, and alerts | published | [history](../e2e/tests/uptime.spec.ts), [delivery](../e2e/tests/alerts.spec.ts), [chat](../e2e/tests/chat.spec.ts), [email](../e2e/tests/email.spec.ts), [capacity](../e2e/tests/monitor-capacity.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts) |
| Public status pages | published | [pages](../e2e/tests/status-pages.spec.ts), [pending MFA](../e2e/tests/mfa.spec.ts), [isolation](../e2e/tests/organization-isolation.spec.ts), [deletion](../e2e/tests/deletion.spec.ts), [accessibility](../e2e/tests/accessibility.spec.ts) |

## 7. Integrations

| Feature | Status | Test |
| --- | --- | --- |
| Setup wizard for SDKs | pending | |
| OAuth provider | pending | |
| MCP server | pending | |
| Public API that is compatible with Sentry, with an OpenAPI document | pending | |
| Android symbols with ProGuard | pending | |
| Native symbols, minidumps, and reprocessing | pending | |
| Metrics endpoint for operators | pending | |
| Import from GlitchTip | pending | |

## 8. Sentry features

Parity with GlitchTip is complete before this section, and #494 is closed. Not planned in detail. After section 7, the maintainer sets the order for session replay, dashboards, profiling, and other features.
