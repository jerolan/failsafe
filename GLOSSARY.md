# Failsafe

Failsafe receives errors and other telemetry from applications that use a Sentry SDK, and helps their teams find and fix the causes.

## Language

### Tenancy

**Organization**:
The top-level owner of projects, teams, and members.
_Avoid_: Account, workspace, tenant

**Project**:
One monitored application or service. Its events, issues, and settings are separate from those of other projects.
_Avoid_: App, service

**Team**:
A group of members that has access to a set of projects.
_Avoid_: Group

**Member**:
A user's participation in one organization, with a role.
_Avoid_: Collaborator

**Environment**:
The deployment stage that an SDK reports, such as `production`.
_Avoid_: Stage

### Errors

**DSN**:
The URL that an SDK uses to send data to one project. It contains the server address, a public key, and the project ID.
_Avoid_: Endpoint, connection string

**Event**:
One occurrence that an SDK reports.
_Avoid_: Error, exception, log

**Issue**:
A set of events in one project linked by one or more fingerprints. A GitHub issue is always called a "GitHub issue".
_Avoid_: Error, bug, ticket

**Fingerprint**:
A value that links an event to an issue. Either the application stack or the full stack can match. An SDK can replace or extend the default fingerprints.
_Avoid_: Hash, group key

**Regression**:
A resolved issue that receives a new event and becomes unresolved again.
_Avoid_: Reopened issue

**Release**:
A version of a monitored application, as named by its team.
_Avoid_: Version, deploy

**Source map**:
A file that connects compiled JavaScript to its original source. It belongs to a release or a debug ID.
_Avoid_: Artifact, bundle

**Alert rule**:
A project condition that sends a notification when it is met.
_Avoid_: Alarm, trigger

### Other telemetry

**Transaction**:
One timed operation that an SDK reports, with its spans.
_Avoid_: Request, trace

**Monitor**:
A configured watch on a URL, port, or scheduled job.
_Avoid_: Check, probe

**Check**:
One result that a monitor records.
_Avoid_: Ping

### Delivery

**Reference**:
GlitchTip 7.0.0, the product whose behavior defines parity.
_Avoid_: Upstream, original

**Parity**:
A user or an SDK gets the same result from Failsafe as from the reference. The internal design can be different.
_Avoid_: Clone, one-to-one copy

**Feature**:
One row in the feature map: a capability that a person or an SDK can use.
_Avoid_: Flow, ticket

**Increment**:
One or more verified features that are deployed together and leave the product usable.
_Avoid_: Sprint, phase, milestone
