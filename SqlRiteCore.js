import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/**
 * @typedef {object} SqlRiteOptions
 * @property {string} [path] Database file path (default ":memory:").
 * @property {string|string[]} [dir] Directory or directories scanned for .sql files.
 * @property {string|string[]} [functions] Module path(s) for custom SQL functions.
 * @property {Record<string, string|number|bigint|boolean|null>} [params] $var substitutions for INIT blocks.
 * @property {boolean} [worker] Run async SqlRite in Worker threads (default true). Set false to back the async facade with an in-thread SqlRiteSync instance (mutually exclusive with readers > 0).
 * @property {number} [readers] Read-only Workers per file-backed async instance (default 0); total Workers are 1 + readers.
 * @property {number} [timeout] busy_timeout in ms (default 5000); 0 restores immediate SQLITE_BUSY.
 * @property {number} [cacheSize] cache_size: positive = pages, negative = KiB of memory.
 * @property {number} [mmapSize] mmap_size: bytes of memory-mapped I/O; 0 disables. Inert on :memory:.
 * @property {number} [maxPageCount] max_page_count: hard db-size ceiling in pages.
 * @property {"OFF"|"NORMAL"|"FULL"|"EXTRA"} [synchronous] WAL synchronization policy (default NORMAL). OFF can corrupt after an OS crash or power loss; EXTRA equals FULL in WAL.
 * @property {boolean} [readOnly] Open the database in read-only mode (passthrough to DatabaseSync; skips WAL journal_mode PRAGMA).
 */

/**
 * @typedef {object} Chunk
 * @property {string} type INIT, EXEC, TX, PREP, or MIGRATE.
 * @property {string} name Tag name.
 * @property {string} sql Block body.
 * @property {boolean} [bigint] Read integer outputs (PREP rows and EXEC/TX/PREP write metadata) as BigInt.
 * @property {number} [version] MIGRATE only: schema version recorded in user_version.
 */

/** @typedef {Chunk & { version: number }} Migration */

/** @typedef {{ INIT: Chunk[], EXEC: Chunk[], TX: Chunk[], PREP: Chunk[], MIGRATE: Migration[] }} Chunks */

/** @typedef {{ changes: number|bigint, lastInsertRowid: number|bigint }} SqlRiteResult */

/** @typedef {{ key: string, token: string }} SqlParam */

export default class SqlRiteCore {
	// Captures: 1=type, 2=name, 3=trailing flags (rest of the tag line, e.g. "bigint";
	// for MIGRATE a cosmetic label). MIGRATE names are versions: digits only.
	static #CHUNK_REGEX = /^--\s*(INIT|EXEC|TX|PREP|MIGRATE):\s*(\w+)(.*)$/gim;

	// Connection-scoped write metadata. Always read as BigInt so stale >2^53 rowids
	// never throw inside SQLite before SqlRite validates whether the current write produced them.
	static #META_SQL = "SELECT last_insert_rowid() AS lastInsertRowid, changes() AS changes";
	static #MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
	static #MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

	// Names that can never become methods on either facade.
	static #RESERVED = new Set(["constructor", "close", "open", "ready"]);
	// SQLite PRAGMA user_version is stored as a signed 32-bit integer in the DB header.
	static #MAX_USER_VERSION = 0x7fff_ffff;
	static #DEFAULT_TIMEOUT = 5000;
	static #SQLITE_BUSY = 5;
	static #BUSY_RETRY_INTERVAL = 10;
	static #BUSY_WAIT = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

	// Optional inline-flag prefix for REGEXP, e.g. `(?i)foo`. A native scoped group
	// `(?i:...)` has a trailing colon, so it won't match here and passes through untouched.
	static #REGEXP_FLAG_PREFIX = /^\(\?([a-z]+)\)/;

	// LRU bound for the per-connection REGEXP cache: authored patterns are few, but
	// `col REGEXP other_col` feeds arbitrary runtime strings — unbounded, that leaks.
	static #REGEXP_CACHE_MAX = 256;

	// Connection posture. Spread under user options, so callers can override any of these.
	static #HARDENED = Object.freeze({
		enableForeignKeyConstraints: true, // enforce relational constraints
		enableDoubleQuotedStringLiterals: false, // reject the DQS misfeature (a typo'd identifier becomes a string)
		defensive: true, // block schema/page self-corruption (writable_schema, journal_mode=OFF, shadow tables)
	});

	// Curated, overridable tuning knobs → integer-validated PRAGMA. PRAGMA can't bind params, but
	// each value is a validated safe integer, so interpolation is injection-free. Fail-hard on bad input.
	static #TUNING = Object.freeze([
		{
			option: "cacheSize",
			pragma: "cache_size",
			ok: (v) => Number.isSafeInteger(v),
			want: "a safe integer",
		},
		{
			option: "mmapSize",
			pragma: "mmap_size",
			ok: (v) => Number.isSafeInteger(v) && v >= 0,
			want: "a non-negative safe integer",
		},
		{
			option: "maxPageCount",
			pragma: "max_page_count",
			ok: (v) => Number.isSafeInteger(v) && v > 0,
			want: "a positive safe integer",
		},
	]);

	// Documented PRAGMA synchronous values (https://www.sqlite.org/pragma.html#pragma_synchronous).
	// Full enum, not a value veto: explicit OFF is a deliberate, visible choice.
	static #SYNCHRONOUS = Object.freeze(["OFF", "NORMAL", "FULL", "EXTRA"]);

	/**
	 * @param {SqlRiteOptions & { path: string }} options
	 * @returns {DatabaseSync}
	 */
	static openDb(options) {
		// timeout (busy_timeout, ms): non-zero default so concurrent writers wait instead of an
		// immediate SQLITE_BUSY, completing the WAL posture. Native option; overridable by the user.
		return new DatabaseSync(options.path, {
			timeout: SqlRiteCore.#DEFAULT_TIMEOUT,
			...SqlRiteCore.#HARDENED,
			...options,
		});
	}

	static #isBusy(error) {
		return (
			error instanceof Error &&
			"errcode" in error &&
			(Number(error.errcode) & 0xff) === SqlRiteCore.#SQLITE_BUSY
		);
	}

	/**
	 * @param {DatabaseSync} db
	 * @param {string} sql
	 * @param {number} configuredTimeout
	 */
	static #execWithBusyRetry(db, sql, configuredTimeout) {
		// SQLite may skip its busy handler to break a lock-upgrade deadlock. WAL setup
		// is idempotent, so this one posture operation can safely retry; client SQL cannot.
		const timeout = Number.isSafeInteger(configuredTimeout) ? Math.max(0, configuredTimeout) : 0;
		const deadline = performance.now() + timeout;
		let adjustedTimeout = false;

		try {
			for (;;) {
				try {
					db.exec(sql);
					return;
				} catch (error) {
					const remaining = deadline - performance.now();
					if (!SqlRiteCore.#isBusy(error) || remaining <= 0) throw error;

					Atomics.wait(
						SqlRiteCore.#BUSY_WAIT,
						0,
						0,
						Math.min(SqlRiteCore.#BUSY_RETRY_INTERVAL, remaining),
					);
					const retryTimeout = Math.max(0, Math.ceil(deadline - performance.now()));
					db.exec(`PRAGMA busy_timeout = ${retryTimeout};`);
					adjustedTimeout = true;
				}
			}
		} finally {
			if (adjustedTimeout) db.exec(`PRAGMA busy_timeout = ${timeout};`);
		}
	}

	/**
	 * @param {DatabaseSync} db
	 * @param {SqlRiteOptions} [options]
	 */
	static initDb(db, options = {}) {
		if (!options.readOnly) {
			SqlRiteCore.#execWithBusyRetry(
				db,
				"PRAGMA journal_mode = WAL;",
				options.timeout ?? SqlRiteCore.#DEFAULT_TIMEOUT,
			);
		}
		// Applied before migrations and INIT blocks so the earliest writes on a
		// connection can honor the selected synchronization policy; the default stays NORMAL,
		// SQLite's recommended WAL posture.
		const synchronous = options.synchronous === undefined ? "NORMAL" : options.synchronous;
		if (!SqlRiteCore.#SYNCHRONOUS.includes(synchronous)) {
			throw new Error(`SqlRite: synchronous must be one of ${SqlRiteCore.#SYNCHRONOUS.join(", ")}`);
		}
		db.exec(`PRAGMA synchronous = ${synchronous};`);

		for (const { option, pragma, ok, want } of SqlRiteCore.#TUNING) {
			const value = options[option];
			if (value === undefined) continue;
			if (!ok(value)) throw new Error(`SqlRite: ${option} must be ${want}`);
			db.exec(`PRAGMA ${pragma} = ${value};`);
		}

		if (!SqlRiteCore.#hasFunction(db, "'x' REGEXP 'x'")) {
			const regexCache = new Map();
			db.function("regexp", { deterministic: true }, (pattern, string) => {
				// SQL three-valued logic: a NULL pattern or subject yields NULL, never a match.
				if (pattern === null || string === null) return null;
				const key = String(pattern);
				let re = regexCache.get(key);
				if (re) {
					regexCache.delete(key); // LRU: re-insertion below refreshes recency
				} else {
					re = SqlRiteCore.#compileRegExp(key);
					if (regexCache.size >= SqlRiteCore.#REGEXP_CACHE_MAX) {
						regexCache.delete(regexCache.keys().next().value);
					}
				}
				regexCache.set(key, re);
				// REGEXP is boolean over a cached, reused RegExp, so neutralize the stateful
				// flags each row: `g` becomes a no-op and `y` (sticky) anchors at the start.
				re.lastIndex = 0;
				return re.test(String(string)) ? 1 : 0;
			});
		}

		if (!SqlRiteCore.#hasFunction(db, "uuid()")) {
			db.function("uuid", () => crypto.randomUUID());
		}
	}

	static async registerFunctions(db, functions) {
		if (!functions) return;
		const paths = Array.isArray(functions) ? functions : [functions];

		for (const funcPath of paths) {
			const resolved = resolve(funcPath);
			const mod = await import(pathToFileURL(resolved).href);
			const handler = mod.default;
			if (typeof handler !== "function") {
				throw new Error(`SqlRite: ${funcPath} must have a default export that is a function`);
			}
			const name = basename(resolved, extname(resolved));
			const opts = {};
			if (mod.deterministic) opts.deterministic = true;
			db.function(name, opts, handler);
		}
	}

	static #hasFunction(db, expr) {
		try {
			db.prepare(`SELECT ${expr}`);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Compile a REGEXP pattern, honoring an optional leading `(?flags)` prefix.
	 * Invalid flags throw via the RegExp constructor; stateful flags are tamed at call time.
	 * @param {string} pattern
	 * @returns {RegExp}
	 */
	static #compileRegExp(pattern) {
		const match = SqlRiteCore.#REGEXP_FLAG_PREFIX.exec(pattern);
		const flags = match ? match[1] : "";
		return new RegExp(match ? pattern.slice(match[0].length) : pattern, flags);
	}

	/**
	 * @param {SqlRiteOptions} options
	 * @returns {Chunks}
	 */
	static loadChunks(options) {
		const dirs = Array.isArray(options.dir) ? options.dir : [options.dir];
		const files = dirs.flatMap((d) => SqlRiteCore.getFiles(d));
		return SqlRiteCore.parseSql(files);
	}

	static getFiles(dir) {
		return readdirSync(dir, { withFileTypes: true, recursive: true })
			.filter((f) => f.isFile() && f.name.endsWith(".sql"))
			.map((f) => join(f.parentPath, f.name))
			.toSorted(
				(a, b) =>
					basename(a).localeCompare(basename(b), undefined, {
						numeric: true,
						sensitivity: "base",
					}) || a.localeCompare(b),
			);
	}

	/**
	 * @param {string[]} files
	 * @returns {Chunks}
	 */
	static parseSql(files) {
		/** @type {Chunks} */
		const chunks = { INIT: [], EXEC: [], TX: [], PREP: [], MIGRATE: [] };
		/** @type {Map<string, { type: string, file: string }>} */
		const seen = new Map();
		/** @type {Map<number, string>} */
		const versions = new Map();

		for (const file of files) {
			const content = readFileSync(file, "utf8");
			const matches = [...content.matchAll(SqlRiteCore.#CHUNK_REGEX)];

			for (let i = 0; i < matches.length; i++) {
				const match = matches[i];
				const type = match[1].toUpperCase();
				const name = match[2];
				const bigint = /\bbigint\b/i.test(match[3]);
				const start = match.index + match[0].length;
				const end = matches[i + 1]?.index ?? content.length;

				const sql = content.slice(start, end).trim();
				if (!sql) continue;

				if (type === "MIGRATE") {
					if (!/^\d+$/.test(name) || Number(name) < 1) {
						throw new Error(
							`SqlRite: MIGRATE version must be a positive integer, got "${name}" (${file})`,
						);
					}
					const version = Number(name);
					if (version > SqlRiteCore.#MAX_USER_VERSION) {
						throw new Error(
							`SqlRite: MIGRATE version ${version} exceeds SQLite 32-bit user_version max (${SqlRiteCore.#MAX_USER_VERSION}) (${file})`,
						);
					}
					const prevFile = versions.get(version);
					if (prevFile) {
						throw new Error(
							`SqlRite: duplicate MIGRATE version ${version} (${file}, already in ${prevFile})`,
						);
					}
					versions.set(version, file);
					chunks.MIGRATE.push({ type, name, sql, version });
					continue;
				}

				if (type !== "INIT" && SqlRiteCore.#RESERVED.has(name)) {
					throw new Error(`SqlRite: "${name}" is a reserved name (${type} in ${file})`);
				}

				const prev = type !== "INIT" ? seen.get(name) : undefined;
				if (prev) {
					console.warn(
						`SqlRite: duplicate name "${name}" (${type} in ${file}) overwrites (${prev.type} in ${prev.file})`,
					);
					const list = chunks[prev.type];
					const index = list.findIndex((c) => c.name === name);
					if (index !== -1) list.splice(index, 1);
				}
				if (type !== "INIT") {
					seen.set(name, { type, file });
				}

				chunks[type].push({ type, name, sql, bigint });
			}
		}

		return chunks;
	}

	/**
	 * Apply pending -- MIGRATE chunks: every version above the database's
	 * PRAGMA user_version, ascending, each atomically with its version bump.
	 * Zero writes when the database is current, so readOnly connections open.
	 * @param {DatabaseSync} db
	 * @param {Migration[]} migrations
	 */
	static applyMigrations(db, migrations) {
		if (migrations.length === 0) return;
		const read = db.prepare("PRAGMA user_version");
		const current = /** @type {any} */ (read.get()).user_version;
		const pending = migrations
			.filter((m) => m.version > current)
			.toSorted((a, b) => a.version - b.version);

		for (const m of pending) {
			SqlRiteCore.#scan(m.sql, `MIGRATE ${m.version}`, undefined);
			db.exec("BEGIN IMMEDIATE");
			try {
				// Re-check under the write lock: a concurrent opener may have won the race.
				if (/** @type {any} */ (read.get()).user_version >= m.version) {
					db.exec("COMMIT");
					continue;
				}
				db.exec(m.sql);
				// user_version lives in the header page: the bump commits or rolls back
				// with the body. The version is a validated integer — injection-free.
				db.exec(`PRAGMA user_version = ${m.version}`);
				db.exec("COMMIT");
			} catch (error) {
				if (db.isTransaction) db.exec("ROLLBACK");
				throw error;
			}
		}
	}

	/**
	 * @param {string} sql
	 * @param {Record<string, unknown>} [params]
	 * @param {string} [context] Block identity for error messages.
	 */
	static template(sql, params, context = "SQL block") {
		return SqlRiteCore.#scan(sql, context, params);
	}

	/**
	 * Format a single value interpolated into trusted SQL (-- INIT / -- EXEC / -- TX).
	 * Fails hard on undefined and non-finite numbers; inlines numbers, BigInts,
	 * booleans, and null; single-quote escapes strings and other values via String().
	 * @param {unknown} value
	 * @param {string} key
	 * @param {string} context
	 */
	static #formatTemplateValue(value, key, context) {
		if (value === null) return "NULL";
		if (value === undefined) {
			throw new Error(`SqlRite: unsupported parameter type undefined for $${key} in ${context}`);
		}
		if (typeof value === "number") {
			if (!Number.isFinite(value)) {
				throw new Error(`SqlRite: non-finite number for $${key} in ${context}`);
			}
			return String(value);
		}
		if (typeof value === "bigint") return String(value);
		if (typeof value === "boolean") return value ? "1" : "0";
		return `'${String(value).replaceAll("'", "''")}'`;
	}

	/**
	 * Single-pass SQL lexer: skips string literals, quoted identifiers (`"`, `` ` ``, `[...]`),
	 * and comments (`--`, `/* ... *\/`). Invokes `onParam` for every parameter-shaped token
	 * (`$x`, `:x`, `@x`) outside ignored regions.
	 * @param {string} sql
	 * @param {(prefix: string, key: string, start: number, end: number) => void} onParam
	 */
	static #forEachParam(sql, onParam) {
		for (let i = 0; i < sql.length; i++) {
			const char = sql[i];

			if (char === "'" || char === '"' || char === "`") {
				const quote = char;
				while (++i < sql.length) {
					if (sql[i] !== quote) continue;
					if (sql[i + 1] === quote) {
						i++;
						continue;
					}
					break;
				}
				continue;
			}

			if (char === "[") {
				const end = sql.indexOf("]", i + 1);
				if (end === -1) break;
				i = end;
				continue;
			}

			if (char === "-" && sql[i + 1] === "-") {
				const end = sql.indexOf("\n", i + 2);
				if (end === -1) break;
				i = end;
				continue;
			}

			if (char === "/" && sql[i + 1] === "*") {
				const end = sql.indexOf("*/", i + 2);
				if (end === -1) break;
				i = end + 1;
				continue;
			}

			if (
				(char === "$" || char === ":" || char === "@") &&
				!SqlRiteCore.#isWord(sql.charCodeAt(i - 1)) &&
				SqlRiteCore.#isWord(sql.charCodeAt(i + 1))
			) {
				let end = i + 2;
				while (SqlRiteCore.#isWord(sql.charCodeAt(end))) end++;
				onParam(char, sql.slice(i + 1, end), i, end);
				i = end - 1;
			}
		}
	}

	/**
	 * Extract distinct named parameters referenced in a SQL block outside strings,
	 * quoted identifiers, and comments, in order of first appearance.
	 * @param {string} sql
	 * @param {boolean} [templateOnly] Only collect `$var` template parameters (for EXEC / TX).
	 * @returns {SqlParam[]}
	 */
	static extractParams(sql, templateOnly = false) {
		/** @type {Map<string, string>} */
		const found = new Map();
		SqlRiteCore.#forEachParam(sql, (prefix, key) => {
			if (templateOnly && prefix !== "$") return;
			if (!found.has(key)) found.set(key, `${prefix}${key}`);
		});
		return Array.from(found, ([key, token]) => ({ key, token }));
	}

	/**
	 * Substitute own `$var` keys from `params` (without re-scanning replacements)
	 * and throw on any remaining parameter-shaped token (`$x`, `:x`, `@x`), which
	 * db.exec would otherwise silently bind as NULL.
	 * @param {string} sql
	 * @param {string} context
	 * @param {Record<string, unknown>} [params]
	 */
	static #scan(sql, context, params) {
		let out = "";
		let last = 0;

		SqlRiteCore.#forEachParam(sql, (prefix, key, start, end) => {
			if (prefix === "$" && params && Object.hasOwn(params, key)) {
				out += sql.slice(last, start) + SqlRiteCore.#formatTemplateValue(params[key], key, context);
				last = end;
				return;
			}
			throw new Error(`SqlRite: unbound parameter ${prefix}${key} in ${context}`);
		});

		return last === 0 ? sql : out + sql.slice(last);
	}

	static #isWord(code) {
		return (
			(code >= 48 && code <= 57) ||
			(code >= 65 && code <= 90) ||
			code === 95 ||
			(code >= 97 && code <= 122)
		);
	}

	/**
	 * Prepare the connection-scoped write-metadata query with BigInt reads enabled.
	 * @param {import("node:sqlite").DatabaseSync} db
	 * @returns {import("node:sqlite").StatementSync}
	 */
	static prepareMeta(db) {
		const stmt = db.prepare(SqlRiteCore.#META_SQL);
		stmt.setReadBigInts(true);
		return stmt;
	}

	/**
	 * Convert BigInt write metadata to JS numbers, failing hard if *this* write
	 * produced a rowid outside the safe integer range while returning 0 when a
	 * stale connection-scoped 64-bit rowid was left unchanged by UPDATE/DELETE.
	 * @param {{ changes: bigint, lastInsertRowid: bigint }} raw
	 * @param {bigint} prevRowid
	 * @returns {{ changes: number, lastInsertRowid: number }}
	 */
	static formatWriteResult(raw, prevRowid) {
		const rowid = raw.lastInsertRowid;
		const safeRowid =
			rowid <= SqlRiteCore.#MAX_SAFE_BIGINT && rowid >= SqlRiteCore.#MIN_SAFE_BIGINT;
		if (!safeRowid && rowid !== prevRowid) {
			throw new RangeError(`Value is too large to be represented as a JavaScript number: ${rowid}`);
		}
		return {
			changes: Number(raw.changes),
			lastInsertRowid: safeRowid ? Number(rowid) : 0,
		};
	}

	/**
	 * Run a prepared statement and return write metadata without letting a stale
	 * connection-scoped 64-bit last_insert_rowid() fail an unflagged UPDATE/DELETE.
	 * @param {import("node:sqlite").StatementSync} stmt
	 * @param {Record<string, any>} bound
	 * @param {import("node:sqlite").StatementSync} metaStmt
	 * @param {boolean} bigint
	 * @returns {SqlRiteResult}
	 */
	static runPrepared(stmt, bound, metaStmt, bigint) {
		if (bigint) {
			const { changes, lastInsertRowid } = /** @type {any} */ (stmt.run(bound));
			return { changes, lastInsertRowid };
		}
		const prevRowid = /** @type {any} */ (metaStmt.get()).lastInsertRowid;
		stmt.setReadBigInts(true);
		/** @type {{ changes: bigint, lastInsertRowid: bigint }} */
		let raw;
		try {
			raw = /** @type {any} */ (stmt.run(bound));
		} finally {
			stmt.setReadBigInts(false);
		}
		return SqlRiteCore.formatWriteResult(raw, prevRowid);
	}

	/**
	 * Execute a write callback (-- EXEC / -- TX) and return its write metadata.
	 * @param {import("node:sqlite").StatementSync} metaStmt
	 * @param {boolean} bigint
	 * @param {() => void} fn
	 * @returns {SqlRiteResult}
	 */
	static execMeta(metaStmt, bigint, fn) {
		if (bigint) {
			fn();
			const { changes, lastInsertRowid } = /** @type {any} */ (metaStmt.get());
			return { changes, lastInsertRowid };
		}
		const prevRowid = /** @type {any} */ (metaStmt.get()).lastInsertRowid;
		fn();
		return SqlRiteCore.formatWriteResult(/** @type {any} */ (metaStmt.get()), prevRowid);
	}

	static jsonify(params) {
		if (!params) return {};
		const result = {};

		for (const [key, value] of Object.entries(params)) {
			const cleanKey = key.replace(/^[$:@]/, "");
			result[cleanKey] = SqlRiteCore.#bindable(value, cleanKey);
		}
		return result;
	}

	/**
	 * Normalize `-- PREP` parameters and fail hard if any named parameter
	 * referenced in the statement was omitted (pass explicit `null` for SQL NULL).
	 * @param {Record<string, unknown> | null | undefined} params
	 * @param {SqlParam[]} required
	 * @param {string} context
	 * @returns {Record<string, import("node:sqlite").SQLInputValue>}
	 */
	static bindParams(params, required, context) {
		const bound = SqlRiteCore.jsonify(params);
		for (const { key, token } of required) {
			if (!Object.hasOwn(bound, key)) {
				throw new Error(`SqlRite: unbound parameter ${token} in ${context}`);
			}
		}
		return bound;
	}

	/**
	 * node:sqlite binds null, numbers, bigints, strings, and TypedArrays;
	 * anything else dies there with a generic "cannot be bound". Convert what
	 * has one honest SQL shape (boolean → 1/0, plain object/array → JSON) and
	 * fail-hard, naming the parameter, on what doesn't.
	 * @param {unknown} value
	 * @param {string} key
	 */
	static #bindable(value, key) {
		if (value === null) return null;
		const type = typeof value;
		if (type === "string" || type === "number" || type === "bigint") return value;
		if (type === "boolean") return value ? 1 : 0;
		if (type === "object") {
			if (ArrayBuffer.isView(value)) return value;
			const proto = Object.getPrototypeOf(value);
			if (Array.isArray(value) || proto === Object.prototype || proto === null) {
				return JSON.stringify(value);
			}
		}
		throw new Error(
			`SqlRite: unsupported parameter type ${value?.constructor?.name ?? type} for $${key}`,
		);
	}
}
