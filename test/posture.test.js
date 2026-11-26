import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import SqlRite, { SqlRiteSync } from "../SqlRite.js";
import SqlRiteCore from "../SqlRiteCore.js";

let ROOT = "";
let DIR = "";

before(() => {
	ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-posture-"));
	DIR = path.join(ROOT, "sql");
	fs.mkdirSync(DIR, { recursive: true });
	fs.writeFileSync(
		path.join(DIR, "001.sql"),
		"-- INIT: t\nCREATE TABLE t (name TEXT NOT NULL) STRICT;\n" +
			"-- EXEC: rewriteSchema\nPRAGMA writable_schema = ON;\nUPDATE sqlite_schema SET sql = 'x' WHERE name = 't';",
	);
});

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe("hardened connection posture", () => {
	test("rejects double-quoted string literals (the real dml_strict)", () => {
		// "oops" is not a column; with DQS off it must error at prepare time,
		// not be silently reinterpreted as a string literal.
		const badDir = path.join(ROOT, "dqs");
		fs.mkdirSync(badDir, { recursive: true });
		fs.writeFileSync(
			path.join(badDir, "001.sql"),
			'-- INIT: t\nCREATE TABLE t (name TEXT) STRICT;\n-- PREP: q\nSELECT * FROM t WHERE name = "oops";',
		);
		assert.throws(() => new SqlRiteSync({ dir: badDir }), /no such column: "oops"/);
	});

	test("DQS can be re-enabled via passthrough option", () => {
		const dqsDir = path.join(ROOT, "dqs_on");
		fs.mkdirSync(dqsDir, { recursive: true });
		fs.writeFileSync(
			path.join(dqsDir, "001.sql"),
			'-- INIT: t\nCREATE TABLE t (name TEXT) STRICT;\n-- PREP: q\nSELECT * FROM t WHERE name = "oops";',
		);
		const sql = new SqlRiteSync({ dir: dqsDir, enableDoubleQuotedStringLiterals: true });
		try {
			assert.deepStrictEqual(sql.q.all(), []);
		} finally {
			sql.close();
		}
	});

	test("defensive blocks direct sqlite_schema writes", () => {
		const sql = new SqlRiteSync({ dir: DIR });
		assert.throws(() => sql.rewriteSchema(), /sqlite_master may not be modified/);
		sql.close();
	});

	test("user options override hardened defaults (defensive off)", () => {
		const sql = new SqlRiteSync({ dir: DIR, defensive: false });
		sql.rewriteSchema(); // permitted with defensive disabled
		sql.close();
	});

	test("bad option type fails hard", () => {
		assert.throws(
			() => new SqlRiteSync({ dir: DIR, defensive: "yes" }),
			/options\.defensive.*must be a boolean/,
		);
	});

	test("readOnly opens a rollback-mode file DB without attempting WAL writes (sync & async)", async () => {
		const roDir = path.join(ROOT, "readonly_rollback");
		const roDb = path.join(roDir, "rollback.db");
		fs.mkdirSync(roDir, { recursive: true });
		fs.writeFileSync(
			path.join(roDir, "001.sql"),
			"-- PREP: readItem\nSELECT v FROM items WHERE id = $id;\n-- PREP: mode\nPRAGMA journal_mode;",
		);
		const seed = new DatabaseSync(roDb);
		seed.exec(
			"CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT) STRICT; INSERT INTO items VALUES (1, 'ok');",
		);
		seed.close();

		using syncSql = new SqlRiteSync({ path: roDb, dir: roDir, readOnly: true });
		assert.strictEqual(syncSql.readItem.get({ id: 1 }).v, "ok");
		assert.strictEqual(syncSql.mode.get().journal_mode, "delete");

		await using asyncSql = await SqlRite.open({ path: roDb, dir: roDir, readOnly: true });
		assert.strictEqual((await asyncSql.readItem.get({ id: 1 })).v, "ok");
		assert.strictEqual((await asyncSql.mode.get()).journal_mode, "delete");
	});
});

describe("tuning knobs", () => {
	// busy_timeout reports its value under a column named "timeout", so read by position, not name.
	const pragma = (db, name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];

	test("busy_timeout defaults to a non-zero value", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		assert.strictEqual(pragma(db, "busy_timeout"), 5000);
		db.close();
	});

	test("timeout option overrides the busy_timeout default", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:", timeout: 250 });
		assert.strictEqual(pragma(db, "busy_timeout"), 250);
		db.close();
	});

	test("WAL setup retries an immediate SQLITE_BUSY within timeout", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:", timeout: 100 });
		const exec = db.exec.bind(db);
		let attempts = 0;
		db.exec = (sql) => {
			if (sql === "PRAGMA journal_mode = WAL;") {
				attempts += 1;
				if (attempts < 3) {
					throw Object.assign(new Error("database is locked"), { errcode: 5 });
				}
			}
			return exec(sql);
		};

		try {
			SqlRiteCore.initDb(db, { timeout: 100 });
			assert.strictEqual(attempts, 3);
			assert.strictEqual(pragma(db, "busy_timeout"), 100, "busy timeout must be restored");
		} finally {
			db.close();
		}
	});

	test("WAL setup preserves immediate BUSY when timeout is zero", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:", timeout: 0 });
		const exec = db.exec.bind(db);
		const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
		let attempts = 0;
		db.exec = (sql) => {
			if (sql !== "PRAGMA journal_mode = WAL;") return exec(sql);
			attempts += 1;
			throw busy;
		};

		try {
			assert.throws(
				() => SqlRiteCore.initDb(db, { timeout: 0 }),
				(error) => error === busy,
			);
			assert.strictEqual(attempts, 1);
		} finally {
			db.close();
		}
	});

	test("WAL setup stops retrying when timeout expires", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:", timeout: 20 });
		const exec = db.exec.bind(db);
		const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
		let attempts = 0;
		db.exec = (sql) => {
			if (sql !== "PRAGMA journal_mode = WAL;") return exec(sql);
			attempts += 1;
			throw busy;
		};

		try {
			assert.throws(
				() => SqlRiteCore.initDb(db, { timeout: 20 }),
				(error) => error === busy,
			);
			assert.ok(attempts > 1, "positive timeout must permit retry");
			assert.strictEqual(pragma(db, "busy_timeout"), 20, "busy timeout must be restored");
		} finally {
			db.close();
		}
	});

	test("WAL setup preserves non-BUSY errors without retry", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		const exec = db.exec.bind(db);
		const failure = new Error("posture failed");
		let attempts = 0;
		db.exec = (sql) => {
			if (sql !== "PRAGMA journal_mode = WAL;") return exec(sql);
			attempts += 1;
			throw failure;
		};

		try {
			assert.throws(
				() => SqlRiteCore.initDb(db),
				(error) => error === failure,
			);
			assert.strictEqual(attempts, 1);
		} finally {
			db.close();
		}
	});

	test("cacheSize applies as a signed cache_size (negative = KiB)", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		SqlRiteCore.initDb(db, { cacheSize: -4000 });
		assert.strictEqual(pragma(db, "cache_size"), -4000);
		db.close();
	});

	test("maxPageCount applies as a hard page ceiling", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		SqlRiteCore.initDb(db, { maxPageCount: 1000 });
		assert.strictEqual(pragma(db, "max_page_count"), 1000);
		db.close();
	});

	test("absent knobs are a no-op", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		SqlRiteCore.initDb(db, {}); // must not throw
		db.close();
	});

	test("non-integer cacheSize fails hard", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		assert.throws(
			() => SqlRiteCore.initDb(db, { cacheSize: 1.5 }),
			/cacheSize must be a safe integer/,
		);
		db.close();
	});

	test("negative mmapSize fails hard", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		assert.throws(
			() => SqlRiteCore.initDb(db, { mmapSize: -1 }),
			/mmapSize must be a non-negative safe integer/,
		);
		db.close();
	});

	test("non-positive maxPageCount fails hard", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		assert.throws(
			() => SqlRiteCore.initDb(db, { maxPageCount: 0 }),
			/maxPageCount must be a positive safe integer/,
		);
		db.close();
	});
	test("synchronous defaults to NORMAL on the writing connection", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		SqlRiteCore.initDb(db, {});
		assert.strictEqual(pragma(db, "synchronous"), 1);
		db.close();
	});

	test("synchronous FULL, OFF, and EXTRA apply as documented", () => {
		for (const [value, code] of [
			["FULL", 2],
			["OFF", 0],
			["EXTRA", 3],
		]) {
			const db = SqlRiteCore.openDb({ path: ":memory:" });
			SqlRiteCore.initDb(db, { synchronous: value });
			assert.strictEqual(pragma(db, "synchronous"), code);
			db.close();
		}
	});

	test("invalid synchronous values fail hard instead of weakening silently", () => {
		for (const synchronous of ["yes", "full", 2, false, {}, null]) {
			const db = SqlRiteCore.openDb({ path: ":memory:" });
			assert.throws(
				() => SqlRiteCore.initDb(db, { synchronous }),
				/synchronous must be one of OFF, NORMAL, FULL, EXTRA/,
			);
			db.close();
		}
	});

	test("synchronous is applied before migrations run", () => {
		const db = SqlRiteCore.openDb({ path: ":memory:" });
		const exec = db.exec.bind(db);
		const order = [];
		db.exec = (sql) => {
			order.push(sql);
			return exec(sql);
		};
		try {
			SqlRiteCore.initDb(db, { synchronous: "FULL" });
			SqlRiteCore.applyMigrations(db, [
				{ type: "MIGRATE", name: "1", sql: "CREATE TABLE t (v);", version: 1 },
			]);
			const syncIndex = order.indexOf("PRAGMA synchronous = FULL;");
			const migrationIndex = order.indexOf("CREATE TABLE t (v);");
			assert.ok(syncIndex !== -1 && migrationIndex !== -1, "both statements must run");
			assert.ok(syncIndex < migrationIndex, "synchronous must precede migration writes");
		} finally {
			db.close();
		}
	});
});
