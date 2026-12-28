# Resolve an issue in a release

On an issue, or with issues selected from one project, open **Resolve in…** and choose:

- **Current release**: the latest project release by finalization time, falling back to creation time.
- **Next release**: expect the fix after the greatest semantic version in the project. For date-ordered projects, use the release each issue was last seen in, falling back to the latest project release if the issue has no versioned events. A bulk selection can therefore have different starting versions.
- **Named release**: enter the exact version, including the package and build code.

Choose **Apply**. The project needs a release even for **Next release**. The separate **Resolve** button still lets any new event reopen the issue. Reopening, ignoring or resolving without a release clears the fix. A merge keeps the survivor's fix. Both halves of a split inherit the fix.

Events without a release and events from earlier releases only increase the count. With **Current release** or **Named release**, an event from the chosen release itself or any later one is a regression. With **Next release**, the starting version still counts as unfixed: only a later version reopens the issue. For example, after choosing **Next release** at `shop@2`, `shop@2` stays resolved and `shop@3` reopens it.

During a rolling upgrade an old writer still reopens on any new event and clears the fix. Wait for all writers to upgrade before relying on release protection.

## Release order

A version such as `shop@2.4.1+10` has a package and a numeric version. The package qualifies the version and is ignored in comparisons. Compare up to four numeric components, then prerelease text (before stable), then build code. Numeric builds sort by number, ahead of text builds. Bare versions like `2.4.1` use creation time.

Both versions must qualify and the project must use semantic versions. With one or two releases, the newest must qualify. With three to nine, at least one of the newest three must qualify. With ten or more, at least three of the newest ten must also qualify. Otherwise compare creation times. This sample uses creation time even when selecting **Current release** used a finalization time.

If a project switches to semantic versioning after resolution, Sentry can fall back from a stale starting version to a separately recorded fix release (`GroupResolution.has_resolution`). Failsafe keeps one boundary and uses creation times when it cannot compare both versions semantically.

For date-ordered projects, **Next release** uses retained `release` tags that match a release in the project. On the latest UTC day with a match, a tie goes to the newest event with a matching indexed tag. If no such event has indexed tags (older writers), the most recently created release wins, then the highest release ID. During a merge or split, wait for the move to finish and retry if the API returns 409.

Release versions can contain 255 characters. Search tags normalize whitespace, keep only the first 200 characters of a value and include at most 200 tags per event. A missing or shortened tag cannot identify the full version. An exact project release matching that shortened value can win instead. Otherwise the resolver uses the most recent eligible tag, or the latest project release if none match. Choose **Named release** to specify a long version exactly.

## API

With `event:write`, PUT `/api/0/issues/{id}/` or `/api/0/organizations/{org}/issues/?id=12&id=34`. Examples:

```json
{"status":"resolved","statusDetails":{"inRelease":"latest"}}
{"status":"resolved","statusDetails":{"inNextRelease":true}}
{"status":"resolved","statusDetails":{"inRelease":"shop@2.4.1+10"}}
```

`latest` is reserved. GET the issue with `event:read` to see `statusDetails`. Current and named fixes return `inRelease`. For **Next release**, a semantic project returns its starting version in `inRelease`; a date-ordered project returns the first known successor in `inRelease`, or `inNextRelease: true` until one exists. The issue page keeps the original **Next release** choice. An unknown version or a selection across projects returns 400.
