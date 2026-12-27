# Resolve an issue in a release

On an issue, or with issues selected from one project, open **Resolve in…** and choose:

- **Current release**: the latest project release by finalization time, falling back to creation time.
- **Next release**: wait for the first later release added to this project. The issue page shows the pending state, then the version. A build or an event on another issue can supply it.
- **Named release**: enter the exact version, including the package and build code.

Choose **Apply**. The project needs a release even for **Next release**. The separate **Resolve** button still lets any new event reopen the issue. Reopening, ignoring or resolving without a release clears the fix. A merge keeps the survivor's fix. Both halves of a split inherit the fix.

An event without a release or from the fixed release or an earlier one counts toward the issue and leaves it resolved. A later release causes a regression. During a rolling upgrade an old writer still reopens on any new event and clears the fix. Wait for all writers to upgrade before relying on release protection.

## Release order

A version such as `shop@2.4.1+10` has a package and a numeric version. The package qualifies the version and is ignored in comparisons. Compare up to four numeric components, then prerelease text (before stable), then build code. Numeric builds sort by number, ahead of text builds. Bare versions like `2.4.1` use creation time.

Both versions must qualify and the project must use semantic versions. With one or two releases, the newest must qualify. With three to nine, at least one of the newest three must qualify. With ten or more, at least three of the newest ten must also qualify. Otherwise compare creation times. This sample uses creation time even when selecting **Current release** used a finalization time.

## API

With `event:write`, PUT `/api/0/issues/{id}/` or `/api/0/organizations/{org}/issues/?id=12&id=34`. Examples:

```json
{"status":"resolved","statusDetails":{"inRelease":"latest"}}
{"status":"resolved","statusDetails":{"inNextRelease":true}}
{"status":"resolved","statusDetails":{"inRelease":"shop@2.4.1+10"}}
```

`latest` is reserved. GET the issue with `event:read` to see `statusDetails`. A pending resolution returns `inNextRelease`; a known version returns `inRelease`. An unknown version or a selection across projects returns 400.
