# Source maps

A build uploads its scripts and source maps with `sentry-cli`. Then an error of a minified script shows the original file, line, function, and code.

## Sub-features

- Find a file by debug ID (`sourcemaps inject`), or by release, dist, and name (`--release`).
- Check the original title and location. With default grouping, compare the original frames. An explicit SDK fingerprint can override that grouping.
- Each frame also shows the place in the minified file ("From ...").
- If a source map is missing or not usable, the event stays readable, and "Some frames do not show the source code" tells the reason.

## How to get to it (user POV)

Run `sentry-cli sourcemaps inject <folder>` and `sentry-cli sourcemaps upload <folder>` in the build. Open the next error of the application.

## Driving it with sentry-cli and a local server

1. `instance.sh setup`, then `instance.sh dsn`. Create a token with the scope `project:releases` on `/tokens`.
2. Set the four `SENTRY_*` variables as in [releases.md](releases.md). Then make an application, and open it before the upload:

   ```sh
   cd e2e
   folder=$(node sdks.ts build)
   cli=node_modules/sentry-cli-3/bin/sentry-cli
   $cli sourcemaps inject $folder
   node sdks.ts open $folder <dsn>
   ```

3. Open the issue. The frames are in `app.min.js`, and "Some frames do not show the source code" tells that no upload has this debug ID.
4. Upload, and open the application again:

   ```sh
   $cli sourcemaps upload $folder
   node sdks.ts open $folder <dsn>
   ```

5. A new issue is in `countItems(...cart.ts)`. Open it: the source code has the marked line, and "From" names `app.min.js`. Look at it at 390 px width too.
6. Do steps 2 to 4 without `inject`, with a new folder, `upload --release web@1`, and `node sdks.ts open $folder <dsn> web@1`.

Automated proof: `cd e2e && npx playwright test sourcemaps reference`, and `go test ./internal/sourcemaps`.

## Gotchas

- An upload changes only events that arrive after it.
- Version 4 changes the local files at each upload. Use `--no-rewrite` to prevent it.
- A file can have 64 MB. An upload can have 256 MB compressed, and 1 GB after decompression. A larger one gets a clear answer.
- The debug ID wins. With a release, an upload that has a `dist` matches only events with the same `dist`. An upload without one matches all events. The closest path wins.
- A [source link](projects.md#source-links) opens the original file, not the minified one.

## Chunks and checksums

With `project:releases`, use the [API helper](api.md) to read `organizations/acme/chunk-upload/`. Check `chunkSize` and `hashAlgorithm` before the CLI upload. After the `web@1` upload, read `organizations/acme/releases/web@1/files/`. Append `?checksum=` and one file’s `sha1`. Only matching files remain. Forty zeros give an empty list.
