# SqlRite — Specification & Reference

The behavior contract and full reference for SqlRite: the paradigm invariants,
exhaustive tag and option semantics, security limits, and the rationale behind
the shape. [README.md](README.md) is the quickstart; this is the authoritative
detail.

## Architecture

Zero-dependency, SQL-first wrapper over `node:sqlite` (Node `>=26`). Three facades
share one core:

- `SqlRiteCore.js` — static utilities: file scan, tag parse, templating,
  PRAGMA/option setup, custom-function registration, write-metadata reads.
- `SqlRiteSync.js` — sync facade over `DatabaseSync`.
- `SqlRite.js` + `SqlWorker.js` — async facade; by default (`worker: true`),
  file-backed databases use a writer Worker plus an optional configurable pool
  of read-only Workers behind a promise-keyed message protocol (pool disabled by
  default; `:memory:` always uses one Worker because SQLite connections do not
  share `:memory:` databases). Passing `worker: false` keeps the same async
  Promise facade backed by an in-thread `SqlRiteSync` instance (zero Worker
  isolates).
- `scripts/codegen.js` — emits `SqlRite.d.ts` for the generated methods.

## Paradigm & invariants

These are the contracts that define SqlRite. Changing code in ways that violate
them is a paradigm break, not a refactor.

- **SQL-first.** All database behavior is declared in `.sql` tags. Logic that
  belongs in SQL does not migrate into JS — there is no query builder, no batch
  API, no JS transaction composition.
- **One trust boundary.** `-- PREP` binds parameters and is the *only* path for
  runtime or untrusted values. `-- EXEC` and `-- TX` string-interpolate and are
  for developer-authored SQL only.
- **Fail-hard, no silent loss.** Bad option types throw at construction; integers
  past `2^53` throw rather than rounding; invalid tuning values throw at open;
  omitted named parameters throw rather than silently binding `NULL`. Contract
  violations surface — they are not absorbed by fallbacks.
- **Curated, not pass-everything.** The hardened posture and tuning knobs are a
  small, opinionated set, not a generic PRAGMA/option passthrough. Every default
  is overridable; the surface stays deliberately narrow.

## Tags

A block runs from its tag line to the next tag (or end of file). Empty blocks are
skipped. `-- INIT` names are not deduplicated; duplicate `EXEC`/`PREP`/`TX` names
emit a warning and the last definition wins; duplicate `MIGRATE` versions throw.
The names `constructor`, `open`, `close`, and `ready` are reserved — an
`EXEC`/`TX`/`PREP` tag using one throws at load (it could never become a
method). Within a directory set, files are scanned recursively and ordered by
basename numerically (`001-*.sql` before `002-*.sql`) into one execution plan.

### -- INIT (schema & pragmas)

Runs once when the DB opens. Use idempotent DDL (`CREATE TABLE IF NOT EXISTS`)
and `PRAGMA`s. Supports `$var` templating from the `params` option (same rules as
`-- EXEC`).

```sql
-- INIT: configure
PRAGMA cache_size = $cacheSize;
```
```javascript
await SqlRite.open({ dir: "sql", params: { cacheSize: 5000 } });
```

### -- PREP (prepared statements)

The only parameterized path for runtime values. Each `-- PREP` method exposes
three modes:

| Mode | For | Returns (sync / async) |
| :-- | :-- | :-- |
| `.run(params)` | `INSERT`/`UPDATE`/`DELETE` | `{ changes, lastInsertRowid }` |
| `.get(params)` | single row | row object or `undefined` |
| `.all(params)` | multiple rows | array of row objects |

- On the async facade, every operation uses the writer by default. For a
  file-backed database with `readers` greater than zero, `.get()` / `.all()`
  first run on the least-busy read-only connection while `.run()` / `-- EXEC` /
  `-- TX` stay on the writer. One reader lets WAL-safe reads bypass long writes;
  multiple readers also let unrelated reads bypass one another. If SQLite
  rejects a `.get()` / `.all()` statement with `SQLITE_READONLY`, SqlRite
  reroutes that call to the writer and pins that statement name to the writer
  for subsequent calls. This preserves result-returning mutations
  such as `INSERT ... RETURNING` without attempting to parse or classify SQL in
  JavaScript.
- Bind with named parameters (`$name`, `:name`, `@name`). The JS interface takes
  an object; a leading `$`/`:`/`@` on keys is stripped, so `{ name }` binds
  `$name`. Every named parameter referenced in the statement must be present in
  `params` — omitting one throws `SqlRite: unbound parameter … in PREP <name>`
  rather than letting SQLite silently bind `NULL`. Pass explicit `null`
  (`{ name: null }`) when SQL `NULL` is intended.
- Plain-object and array parameter values are `JSON.stringify`-ed on input.
  Output is **not** parsed — call `JSON.parse()` yourself.
- Booleans bind as `1`/`0`. `TypedArray`s pass through and bind as `BLOB`.
  Anything else non-primitive — `Date`, `Map`, class instances, `undefined` —
  throws a named `unsupported parameter type` error at the boundary instead of
  dying in `node:sqlite`'s generic bind failure. Pass `date.toISOString()` (or
  epoch ms) explicitly.
- JS `number` values bind as `REAL` — integral or not: storage into `INTEGER`
  columns converts losslessly (STRICT included), but SQL arithmetic on the
  bound value follows `REAL` semantics — `$v / 3` divides as floats. The
  [`bigint`](#bigint-flag) flag cannot help here; it governs reads only. Pass a
  `BigInt` for integer-exact binding — it binds as `INTEGER` without any flag.
  Verified on Node 26.3.1.
- `.run()` returns `{ changes, lastInsertRowid }`, as do `-- EXEC` and `-- TX`.
  Both fields are `number` by default, `BigInt` with the [`bigint`](#bigint-flag)
  flag (or connection-wide `readBigInts: true`); without it, an insert producing
  a `lastInsertRowid` outside the JS safe-integer range (`±(2^53 − 1)`) throws
  rather than rounding. A subsequent unflagged write that leaves SQLite's
  connection-scoped `last_insert_rowid()` unchanged (such as `UPDATE`, `DELETE`,
  or a `WITHOUT ROWID` insert) returns `lastInsertRowid: 0` instead of failing
  on a stale 64-bit rowid left behind by an earlier `bigint` insert.

### -- EXEC (trusted SQL)

`db.exec()` of the block (one or more statements) after `$var` templating. For
developer-authored SQL with constant or developer-supplied inputs — DDL,
`PRAGMA`s, maintenance. It is **not** a parameterized path: string values are
single-quote escaped, finite numbers/BigInts/booleans/`null` are inlined
(`undefined` and non-finite numbers throw), and identifiers are not handled.
Never pass untrusted input through `-- EXEC`; use `-- PREP` for runtime values.

Templating is lexically aware — `$var` tokens inside string literals, quoted
identifiers, and comments are left untouched, and substituted replacements are
not re-scanned (so `{ msg: "costs $5" }` templates clean). After substitution,
any remaining parameter-shaped token (`$x`, `:x`, `@x`) outside quotes and
comments throws `unbound parameter … in EXEC <name>` — under `db.exec` it would
otherwise silently bind `NULL`. Dollar text inside quotes (`'cost: $5'`) and
identifiers containing `$` (`a$b`) stay legal. The same check guards `-- TX`
and `-- INIT`.

```sql
-- EXEC: insertKv
INSERT INTO kv (key, val) VALUES ($key, $val);
```
```javascript
sql.insertKv({ key: "role", val: "admin" }); // val is escaped, not bound
// returns { changes, lastInsertRowid } — number, or BigInt with the `bigint` flag
```

### -- TX (transactions)

`-- EXEC` made transactional: the templated multi-statement body runs wrapped in
`BEGIN IMMEDIATE` / `COMMIT`, and any error triggers `ROLLBACK` before the error
is rethrown (async: rejects). Acquiring the write lock up front lets
`busy_timeout` serialize concurrent writers instead of failing immediately with
`SQLITE_BUSY` on a WAL read-to-write lock upgrade. The whole transaction lives
in one SQL block — there is no JS composition step; in the async facade it is
one Worker round-trip.

```sql
-- TX: transfer
UPDATE acct SET bal = bal - $amt WHERE id = $from;
UPDATE acct SET bal = bal + $amt WHERE id = $to;
```
```javascript
sql.transfer({ from, to, amt }); // both statements commit, or neither does
```

Templating is identical to `-- EXEC` — values are string-interpolated, **not**
bound — so the same trusted-input contract applies. A `-- TX` method returns the
write metadata `{ changes, lastInsertRowid }` (`number`, or `BigInt` with the
[`bigint`](#bigint-flag) flag). Because the body runs via `db.exec()`, it cannot
return result rows: keep intra-transaction data flow in SQL
(`last_insert_rowid()`, subqueries) and read committed results with a separate
`-- PREP` afterward.

### -- MIGRATE (versioned schema evolution)

Once-per-database migrations recorded in the database file's own header via
`PRAGMA user_version` — no ledger table. The version is the explicit integer in
the tag (a trailing label is cosmetic); file names and ordering don't affect
it, so files can be reorganized freely without rewriting history.

```sql
-- MIGRATE: 1 baseline
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;

-- MIGRATE: 2 addEmail
ALTER TABLE users ADD COLUMN email TEXT;
```

At open, before any `-- INIT`, every block with a version above the database's
`user_version` runs in ascending order. Each migration executes inside
`BEGIN IMMEDIATE` together with its `user_version` bump: SQLite DDL is
transactional, so a failed migration rolls back body and bump together and
fails `open()` with the migration's error — no partial states. Concurrent
openers serialize on the write lock (the `busy_timeout` default) and re-check
the version inside it, so a lost race is a no-op, never a double-run.

Rules, all fail-hard:

- Versions are positive 32-bit integers (`1`..`2^31 − 1`, matching SQLite's
  `PRAGMA user_version`), unique across the directory set. An out-of-range or
  duplicate version (e.g. a branch merge where both sides claim `7`) throws at
  load.
- No `$var` templating — migrations are deterministic text, or they are not a
  history. A parameter-shaped token in a pending migration throws at apply
  (under `db.exec` it would silently bind `NULL`).
- Never edit an applied migration. The repo's git history is the audit trail;
  the database records only how far it has advanced.
- A current database takes zero writes, so `readOnly` connections keep opening.

Division of labor: `-- INIT` runs every open (posture, idempotent seeds);
`-- MIGRATE` runs once per database, forever. Non-idempotent DDL
(`ALTER TABLE …`) belongs in `-- MIGRATE`, never `-- INIT`. Read the current
version with a `-- PREP` on `PRAGMA user_version` if you need it.

### bigint flag

Integers are read as JS `number` by default; a value above `2^53 − 1` throws on
read rather than losing precision. Append the `bigint` flag to a tag to read that
statement's integers as `BigInt`:

```sql
-- PREP: feeBalance bigint
SELECT SUM(amount) AS total FROM ledger WHERE account = $account;
```

The flag is the single switch for *all* of a statement's integer output, scoped
to that one statement: result columns for `-- PREP`, and the
`{ changes, lastInsertRowid }` write metadata returned by `-- PREP` `.run()`,
`-- EXEC`, and `-- TX`. Flagged → every integer comes back `BigInt`; unflagged →
`number`, and anything past `2^53` throws. A flagged value is a `BigInt`
(`typeof === "bigint"`): arithmetic cannot mix `BigInt` and `number`, and
`JSON.stringify` throws on `BigInt` (supply a replacer). For a connection-wide
default, pass `readBigInts: true` in options (it passes through to
`DatabaseSync`). Passing a `BigInt` as a parameter already works without the flag.

## Configuration

| Option | Type | Default | Description |
| :-- | :-- | :-- | :-- |
| `path` | `string` | `":memory:"` | SQLite database file path. |
| `dir` | `string \| string[]` | `"sql"` | Directories scanned for `.sql` files. |
| `functions` | `string \| string[]` | — | Module paths for custom SQL functions. |
| `params` | `object` | — | `$var` substitutions for `-- INIT` blocks. |
| `worker` | `boolean` | `true` | Isolate async `SqlRite` in Worker threads. Set `false` to run the async facade in-thread via `SqlRiteSync` (zero Worker isolates; invalid with `readers > 0`). |
| `readers` | non-negative safe integer | `0` | Read-only Workers per file-backed async instance. Total Workers are `1 + readers`; positive values are invalid with `:memory:` or `worker: false`. |

All other keys pass through to the `node:sqlite` `DatabaseSync` constructor (e.g.
`readOnly`, `allowExtension`). Unknown keys are ignored; invalid option types
throw at construction.

### Connection posture

SqlRite applies `journal_mode = WAL` via `PRAGMA` on every writable connection
(skipped when `readOnly: true` so read-only connections can open non-WAL files
without write access). It also applies `synchronous` — `NORMAL` by default,
selectable via the tuning knob below — before migrations and `-- INIT` blocks,
so the earliest writes use the selected synchronization policy.

It also sets these `DatabaseSync` options, each overridable by passing the same
key in your own options:

| Option | SqlRite default | Effect |
| :-- | :-- | :-- |
| `enableForeignKeyConstraints` | `true` | Enforces foreign keys. |
| `enableDoubleQuotedStringLiterals` | `false` | Rejects double-quoted string literals (a misspelled `"identifier"` errors instead of becoming a string). |
| `defensive` | `true` | Blocks SQL that can corrupt the file: `writable_schema`, `journal_mode=OFF`, `schema_version`, shadow-table writes. |
| `timeout` | `5000` | `busy_timeout` in ms — bounds ordinary lock waits and SqlRite's retry of idempotent WAL setup when SQLite bypasses its busy handler. Set `0` to preserve an immediate `SQLITE_BUSY`. |

### Tuning knobs

A small, curated set of overridable knobs, applied as validated `PRAGMA`s on
every connection. `synchronous` is always applied (`NORMAL` by default); the
other knobs leave SQLite's existing setting unchanged when omitted. A supplied
value outside its type or range throws at open.

| Option | Type | PRAGMA | Notes |
| :-- | :-- | :-- | :-- |
| `cacheSize` | `number` | `cache_size` | Positive = pages; negative = KiB of memory. |
| `mmapSize` | `number` (≥ 0) | `mmap_size` | Bytes of memory-mapped I/O; `0` disables. Inert on `:memory:` (nothing to map). |
| `maxPageCount` | `number` (> 0) | `max_page_count` | Hard db-size ceiling in pages — a disk-fill guard. |
| `synchronous` | `"OFF" \| "NORMAL" \| "FULL" \| "EXTRA"` | `synchronous` | WAL synchronization policy, default `NORMAL` — applied before migrations and `-- INIT`. |

For SqlRite's WAL connections, SQLite defines the modes as follows:

| Mode | WAL behavior after an operating-system crash or power loss |
| :-- | :-- |
| `OFF` | Skips filesystem synchronization. The database can be left corrupt; use only for deliberately rebuildable data. |
| `NORMAL` | Preserves database consistency, but a recent committed transaction can be rolled back. This is SqlRite's default. |
| `FULL` | Synchronizes the WAL at each commit; SQLite classifies this as ACID. |
| `EXTRA` | Equivalent to `FULL` in WAL mode. Accepted as an explicit SQLite policy even though it adds no present WAL behavior. |

## Functions

### Built-in

- `REGEXP` — `col REGEXP $pattern` using JavaScript `RegExp`. Compiled patterns
  are cached per connection in a bounded LRU (256 patterns), so runtime-driven
  patterns (`col REGEXP other_col`) cannot grow memory without limit — the
  bound is not a ReDoS mitigation. A `NULL` pattern or subject yields `NULL` (SQL
  three-valued logic), never a match. An optional leading `(?flags)` sets RegExp
  flags — e.g. `(?i)^foo` for case-insensitive. `lastIndex` is reset per row, so
  the stateful flags are deterministic: `g` is a no-op (REGEXP is boolean) and
  `y` (sticky) anchors the match at the start. Genuinely invalid flags throw. A
  native scoped group such as `(?i:…)` passes through unchanged.
- `uuid()` — `crypto.randomUUID()`. Usable as a column default:
  `id TEXT PRIMARY KEY DEFAULT (uuid())`.

### Custom

Point `functions` at JS modules. Each module's filename becomes the SQL function
name. Functions are registered before any SQL block loads, so they are available
in `-- INIT` and prepared statements. Modules resolve dependencies from the host
app's `node_modules`.

```javascript
// db/getTokens.js
export const deterministic = true;   // optional; enables query optimization
export default (text) => text.length; // required; the handler
```
```javascript
const sql = await SqlRite.open({ dir: "sql", functions: ["./db/getTokens.js"] });
```
```sql
-- PREP: longPosts
SELECT * FROM posts WHERE getTokens(body) > 1000;
```

Custom functions need async registration, so `new SqlRiteSync()` does not load
them — use `await SqlRiteSync.open()` (or the async facade) when passing
`functions`.

## Type generation

The package ships `SqlRite.d.ts` covering the static surface — typed options,
results, and facade lifecycles — plus a permissive `[method: string]` index
signature so your dynamic methods type as `any` out of the box. Sharpen to
exact per-method types by generating from your `.sql` files:

```bash
node node_modules/@possumtech/sqlrite/scripts/codegen.js [dir ...]   # default dir "sql"
```

Every directory argument participates in the same generated statement surface,
matching the runtime `dir: string[]` contract. This writes `SqlRite.d.ts` into
your project; point TypeScript at it with a
`paths` override, which takes precedence over the shipped types:

```json
{ "compilerOptions": { "paths": { "@possumtech/sqlrite": ["./SqlRite.d.ts"] } } }
```

The generated file drops the index signature and infers exact named parameter
keys for every `-- PREP`, `-- EXEC`, and `-- TX` block (via `SqlRiteCore`'s
lexical SQL scanner), so typo'd method names, missing required parameters, and
unexpected parameter keys are all compile-time errors. Parameter values stay
`unknown` and result shapes remain caller-supplied (`db.findUser.get<User>({ id })`);
codegen does not infer SQL column or parameter value types. Re-run after adding,
renaming, or changing parameters in tags. (`--base` regenerates the static-only
surface; the library's `prepack` uses it to build the shipped types.)

## Limits & security

- **Trusted-SQL boundary.** `-- EXEC` and `-- TX` are templated, not bound. Only
  `-- PREP` parameterizes runtime values. Routing untrusted input through
  `-- EXEC`/`-- TX` is SQL injection.
- **ReDoS.** `REGEXP` compiles patterns with JavaScript `RegExp`, which
  backtracks: a malicious pattern (e.g. `(a+)+$`) — or attacker-controlled data
  against a vulnerable pattern — can cause catastrophic backtracking. The match
  runs synchronously inside SQLite and cannot be interrupted, freezing the
  process (sync) or wedging the DB worker (async). It is opt-in — only a query
  you author reaches it — so never point `REGEXP` at untrusted patterns or
  unbounded attacker-controlled input. Safe matching of untrusted patterns needs
  a linear-time engine (e.g. RE2) or an out-of-band timeout.
- **Integer precision.** Integer columns read as JS `number` unless a statement
  opts into [`BigInt`](#bigint-flag); without it, a value above `2^53 − 1` throws
  on read rather than losing precision.
- **`-- TX` returns no rows.** It returns only `{ changes, lastInsertRowid }`;
  read committed results with a separate `-- PREP`.
- **Async ordering.** The default and in-memory async facades have one serialized
  Worker. File-backed instances configured with readers have one FIFO writer and
  a least-pending read pool. `.run()` / `-- EXEC` / `-- TX` use the writer;
  `.get()` / `.all()` first use a reader and reroute (and pin that statement)
  to the writer on `SQLITE_READONLY`. There is no total order across lanes. A concurrent read sees
  the last committed WAL snapshot when that statement begins; await an operation
  before issuing a dependent one.
- **Reader connection scope.** When `readers > 0`, migrations and INIT finish
  before async readers open, so their committed schema and data are visible.
  Connection-local state created by INIT, such as TEMP tables, exists only on
  the writer and cannot be used by async `.get()` / `.all()` statements when a
  read pool is configured.
- **Idle instances don't hold the process.** The async facade unrefs its Worker
  whenever no call is in flight and refs it for each round-trip, so an unclosed
  instance can't pin the process while pending work is never dropped. Exiting
  without `close()` is WAL-crash-safe (the next open recovers), but `close()` /
  `await using` remains the clean shutdown.
- **Async errors are structured-cloned.** A rejected call carries the worker's
  original error — class, message, stack, and `cause` survive the boundary;
  non-standard own properties (e.g. an `errcode`) do not.
- **Row object prototypes differ across modes.** `SqlRiteSync` and `SqlRite`
  with `worker: false` return `node:sqlite`'s native null-prototype row objects
  (`[Object: null prototype]`), whereas default Worker mode (`worker: true`)
  structured-clones rows across the Worker boundary into plain
  `Object.prototype` objects. Code that checks `assert.deepStrictEqual` against
  plain object literals or calls `Object.prototype` methods (`row.hasOwnProperty`)
  should use `Object.hasOwn(row, key)` or normalize (`{ ...row }`) when
  targeting both modes.

## Design decisions & non-goals

Durable rationale — why the shape is what it is, and what SqlRite deliberately
does not do.

- **No `db.transaction(fn)` closure.** The async facade cannot `postMessage` a JS
  closure to its Worker, and a JS-composed transaction would violate SQL-first.
  Transactions are the declarative `-- TX` tag instead; the earlier
  `transaction(calls)` batch API was removed for the same reason.
- **No parameter-bound multi-statement `-- TX`.** SQLite's `sqlite3_prepare_v3`
  compiles exactly one statement per `StatementSync` (and `node:sqlite` does not
  expose `pzTail` to iterate a multi-statement block), while `db.exec()` runs
  multiple statements without parameter binding. Supporting bound multi-statement
  blocks would require splitting SQL in JS or inventing a transaction language
  above SQLite. `-- TX` therefore stays trusted-input-only; atomic multi-table
  writes with untrusted runtime values belong in a single bound `-- PREP` backed
  by schema-owned triggers (see [SQL-first patterns](#sql-first-patterns)).
- **Single-Worker default.** Async execution requires moving SQLite off the main
  thread, not allocating a read pool. Every instance therefore defaults to one
  writer Worker and one connection. Applications opt into WAL-safe read/write
  overlap with `readers: 1`, or measured parallel-read capacity with a larger
  value. Each reader adds one Worker and connection to that instance. Dispatch
  chooses the least-pending reader and rotates ties, so a long read does not
  attract unrelated work while an idle reader exists.
- **Opt-in in-thread async mode (`worker: false`).** Worker isolation stays the
  default so heavy SQL stays off the event loop, but each Worker carries a full
  V8 isolate (~24 MiB RSS). On high-density multi-tenant hosts running many
  mostly-idle daemons, `worker: false` preserves the identical `SqlRite` Promise
  API and generated types backed by an in-thread `SqlRiteSync` instance — zero
  Worker isolates at the deliberate trade-off of executing SQL on the calling
  thread. Mutually exclusive with `readers > 0` (fail-hard).
- **SQLite classifies optimistic reads.** With readers configured, file-backed
  async `.get()` / `.all()` calls try the read-only pool first. `SQLITE_READONLY`
  is an internal routing result, not a swallowed failure: the same call runs on
  the writer, pins that statement name to the writer for subsequent calls, and
  returns its rows. This preserves `... RETURNING` and avoids a
  JavaScript SQL parser or new `GET` / `ALL` / `RUN` tags.
- **`busy_timeout` via the native `timeout` option, not a `busyTimeout` knob.**
  `DatabaseSync` already accepts `timeout`; SqlRite only defaults it non-zero
  (`5000` ms). A second PRAGMA-based option would be redundant.
- **Tuning knobs are curated.** `cacheSize`/`mmapSize`/`maxPageCount` are exposed
  with integer validation — SqlRite is not a generic PRAGMA passthrough.
- **`synchronous` is enum-validated over SQLite's full documented set.**
  `OFF` / `NORMAL` / `FULL` / `EXTRA`, default `NORMAL` — SQLite's recommended
  WAL posture. Explicit `OFF` remains available for deliberately rebuildable
  data, with its corruption risk documented; `EXTRA` remains available as the
  exact SQLite enum even though it equals `FULL` under WAL. The fail-hard
  invariant targets surprises, not deliberate trade-offs. The setting is
  applied before migrations because `-- INIT` runs too late to cover them.
- **`PRAGMA dml_strict` is fiction.** Not a real pragma (it reads back
  `undefined`). The DQS-rejection it claimed is already the `node:sqlite` default
  via `enableDoubleQuotedStringLiterals: false`. Verified on Node 26.3.1.
- **Foreign keys via constructor option.** `enableForeignKeyConstraints: true`,
  not a post-hoc `PRAGMA foreign_keys = ON`.
- **No `.ts` source.** A published library cannot ship type-stripped files under
  `node_modules`, so types stay in JSDoc and `SqlRite.d.ts` is generated.
- **No down migrations, ledger table, or migration checksums.** Rolling back is
  restoring a backup — SQLite databases are files. `PRAGMA user_version` plus
  git history replaces the ledger; timestamp/UUID migration naming is rejected
  so version collisions surface at load instead of silently interleaving.
- **No environment configuration.** Tuning flows through exactly two channels:
  the options object (typed, per-instance, fail-hard) and `-- INIT` `$var`
  params (SQL-first). A library reading `SQLRITE_*` env vars would be a third,
  process-global, stringly-typed channel; env-driven config belongs to the host
  app (`--env-file` + `process.env` at the call site).

## SQL-first patterns

Common patterns that stay inside a single bound `-- PREP` without a query
builder, batch API, or JS transaction wrapper:

### Dynamic `IN (...)` filters and bulk inserts via `json_each()`

Because `-- PREP` automatically `JSON.stringify`-s array and plain-object
parameters, SQLite's built-in `json_each()` table-valued function handles
variable-length lists and single-round-trip bulk writes directly in SQL:

```sql
-- PREP: usersByIds
SELECT id, name
FROM users
WHERE id IN (SELECT value FROM json_each($ids));

-- PREP: bulkInsertItems
INSERT INTO items (name, qty)
SELECT json_extract(value, '$.name'), json_extract(value, '$.qty')
FROM json_each($rows);
```
```javascript
const users = await db.usersByIds.all({ ids: [1, 4, 9] });
await db.bulkInsertItems.run({
	rows: [
		{ name: "bolt", qty: 10 },
		{ name: "nut", qty: 20 },
	],
});
```

### Atomic multi-table writes with untrusted runtime input

`-- TX` interpolates parameters and must never receive untrusted runtime values.
When an operation must update multiple tables atomically from arbitrary runtime
input, model it as one bound `-- PREP` against a view (or staging table) with a
schema-owned `INSTEAD OF INSERT` trigger. SQLite executes the trigger body
atomically inside the single statement's implicit transaction, rolling back
every write if any constraint fails:

```sql
-- INIT: publishSchema
CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS tags (
	entry_id TEXT NOT NULL REFERENCES entries(id),
	tag TEXT NOT NULL,
	PRIMARY KEY (entry_id, tag)
) STRICT;
CREATE VIEW IF NOT EXISTS publish_entry AS SELECT NULL AS id, NULL AS body, NULL AS tags;
CREATE TRIGGER IF NOT EXISTS publish_entry_insert
INSTEAD OF INSERT ON publish_entry
BEGIN
	INSERT INTO entries (id, body) VALUES (NEW.id, NEW.body);
	INSERT INTO tags (entry_id, tag)
	SELECT NEW.id, value FROM json_each(NEW.tags);
END;

-- PREP: publishEntry
INSERT INTO publish_entry (id, body, tags) VALUES ($id, $body, $tags);
```
```javascript
await db.publishEntry.run({ id: "e1", body: "untrusted $text 'quotes'", tags: ["sql", "wal"] });
```

## Working with the source

- Discover methods: grep `-- PREP:` / `-- EXEC:` / `-- TX:`. Discover schema:
  grep `-- INIT:`.
- Add an operation: add a tagged block to a `.sql` file, then call `db.<name>`
  (re-run `codegen.js` to refresh types).
- Evolve schema: append a `-- MIGRATE: <n>` block with the next version (grep
  `-- MIGRATE:` for the current max). Never edit an applied migration.
- Bind runtime values with `-- PREP` + a named-parameter object; never
  interpolate untrusted input through `-- EXEC` or `-- TX`.
- Group dependent writes in a single `-- TX` block for atomicity.
- Read integers beyond `2^53` with a `bigint`-flagged `-- PREP`.

## Conventions

- **Commits:** Conventional (`feat:`/`fix:`/`docs:`/`build:`/`chore:`…), scoped to
  an issue number (`#0` when none).
- **Style:** one class per file, `#private` fields, ESM, double quotes, tabs,
  `export default class`. Biome enforces formatting — `npm run lint`.
- **Types:** checked JS via JSDoc + `tsconfig` (`checkJs`, `strict`,
  `noImplicitAny: false`). No `.ts` source — see
  [Design decisions](#design-decisions--non-goals).
- **Tests:** `node --test`, native asserts, specific error matchers. Unit
  alongside source (`*.test.js`); integration in `test/integration/`.
- **Gate:** `npm run check` (lint + typecheck + tests) must be green; coverage
  ≥ 80/80/80.
