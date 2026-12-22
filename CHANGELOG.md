# Changelog

## 7.0.1

Security and bug fix release. Two fixes change responses some applications may rely on: errors only use
`4xx` and `5xx` status codes, and `res.send(Promise.reject(404))` responds `500`. Details below.

### Security
- Upgraded `0http` to 5.2.1: routers mounted at `/` no longer collapse `//admin` into `/admin`, which
  skipped guards registered on `/admin` by the parent, and the sequential router no longer matches request
  targets that do not start with `/`.
- `res.send(stream)` destroys the source when the client disconnects or the response ends early. Sources,
  and their file descriptors, used to leak on every aborted download.
- Error responses drop the `Content-Length`, `Content-Encoding`, `Content-Range`, `ETag` and `Last-Modified`
  headers of the abandoned body. A stale `Content-Length` desynchronized keep-alive connections.
- `res.send(promise)` treats rejections with non-`Error` values as masked errors. They used to be sent to
  the client as a successful response. This includes `Promise.reject(404)`, which now responds `500` like
  `throw 404`; reject with `{ status: 404 }` or an `Error` instead.
- A promise passed to `res.send()` that settles after the response was sent, e.g. by a timeout, no longer
  causes an unhandled rejection that terminates the process. The same applies to rejections that cannot be
  sent, e.g. with an `err.code` that HTTP/2 refuses as a status code.

### Fixed
- `res.send(stream)` fails instead of hanging when the source closes before its end, or was already
  destroyed or consumed.
- Only `4xx` and `5xx` values of `err.status`, `err.code` or `err.statusCode` are used as the status of an
  error response; anything else is skipped, falling back to `500`. Numeric driver codes, e.g. MongoDB's
  `121`, used to become the response status, and codes such as `200` reported failures as successes.
  Use `res.send(body, code)` to respond with other status codes.

### Dependencies
- Updated all development dependencies, resolving every `npm audit` finding.

## 7.0.0

Breaking release. See the [migration guide](MIGRATION.md).

### Breaking
- Upgraded `0http` to 5.2 and made its dependency-free trie router the default. Matching is
  case-sensitive and stricter about route patterns. Set `caseSensitive: false` or
  `router: 'sequential'` for the previous behavior. `routerCacheSize` only applies to the sequential router.
- The default `errorHandler` responds the same way as `res.send(err)`. The status text matches the
  status code (`404 Not Found` instead of `404 Internal Server Error`), and `debugErrors` now applies
  to `next(err)` and thrown errors. Non-`Error` values are wrapped safely.
- `res.send(number)` treats only integers from 100 to 999 as status codes. Other numbers are sent
  as JSON bodies instead of being dropped.
- `package.json` `exports` limits imports to `restana`, `restana/libs/elastic-apm`,
  `restana/libs/newrelic-apm` and `restana/package.json`.
- TypeScript: route registration and `use()` return the object they were called on.
  `getConfigOptions()` returns `Readonly<Options>`, `errorHandler` is `readonly`, and
  `use(router)` without a prefix is no longer accepted.

### Added
- `router` option to select the `'trie'` (default) or `'sequential'` router.
- `caseSensitive` and `ignoreTrailingSlash` options for the trie router.
- Runtime `restana.Protocol` and `restana.Method` objects matching the TypeScript enums.
- TypeScript support for registering multiple middlewares in one `use()` call.
- Type declarations for the Elastic APM and New Relic integrations.
- TypeScript route parameter inference: `service.get('/users/:id', (req) => req.params.id)` and the
  `restana.RouteParams<Path>` helper type.
- `.nvmrc` pinning Node.js 26 (latest stable) for contributors; Node.js 24 LTS remains the minimum.

### Testing
- 100% statement, branch, function and line coverage, enforced at a 99% minimum in `npm test`.
- The test suite also passes on Bun.
- Upgraded mocha to 12 and morgan to 1.12, and dropped the `diff` and `serialize-javascript` overrides,
  resolving all `npm audit` findings in development dependencies.

### Performance
- The sequential router and its dependencies are loaded only when `router: 'sequential'` is selected,
  cutting `require('restana')` time by about 40% and the initial heap by about 0.5 MB.
- `res.send()` no longer registers a `finish` listener per response when no callback is passed.
- Security header options are resolved once per service instead of on every request.

### Fixed
- `res.send(undefined, code)` and promises resolving to `undefined` no longer drop the explicit status code.
- Non-numeric error codes (e.g. `'ENOENT'`) no longer mask a valid `err.statusCode`.
- APM instrumentation names multi-path routes per path instead of joining them (`GET /a,/b`).
- `res.send()` rejects function, symbol and bigint payloads with a `500` error. Functions used to be
  treated as the `res.end()` callback, silently sending an empty `200` response.

## 6.1.0

### Added
- Explicit `trustProxy` and `debugErrors` configuration.
- TypeScript declaration tests and performance smoke checks.
- Reproducible dependency installs through `package-lock.json`.

### Changed
- Listen failures now reject `service.start()` instead of escaping as unhandled errors.
- Error details are masked by default in every environment.
- Boolean bodies, array-valued headers, and `routerCacheSize: 0` behave as documented.
- Configuration snapshots clone and freeze nested arrays and circular plain objects.
- Stream failures use the configured error handler when a response can still be sent.
- Forwarded protocol headers require explicit proxy trust.

### Removed
- Obsolete `disableResponseEvent` references.
- Install-time survey output, legacy Travis configuration, and a broken performance demo.

## 6.0.0

Security-focused release that introduced safe default errors, response-header validation,
default browser security headers, deeply frozen configuration, and opt-in TRACE support.

Earlier release notes remain available in [the full documentation](docs/README.md#breaking-changes).
