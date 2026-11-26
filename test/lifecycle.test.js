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
let DB = "";
let BAD_FUNCTION = "";
let CRASH_DIR = "";
let CRASH_FUNCTION = "";
const SETUP_FAILURES = [
	{
		stage: "SQL loading",
		subdir: "missing",
		error: /ENOENT|no such file or directory/,
	},
	{
		stage: "migration",
		subdir: "migration",
		sql: "-- MIGRATE: 1 broken\nCREATE TABLE duplicate (id); CREATE TABLE duplicate (id);",
		error: /table duplicate already exists/,
	},
	{
		stage: "INIT",
		subdir: "init",
		sql: "-- INIT: broken\nINSERT INTO missing VALUES (1);",
		error: /no such table: missing/,
	},
	{
		stage: "statement preparation",
		subdir: "prepare",
		sql: "-- PREP: broken\nTHIS IS NOT SQL;",
		error: /syntax error/,
	},
];

function assertClosed(db) {
	assert.throws(() => db.exec("SELECT 1"), /database is not open/);
}

before(() => {
	ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-lifecycle-"));
	DIR = path.join(ROOT, "sql");
	DB = path.join(DIR, "lifecycle.db");
	BAD_FUNCTION = path.join(DIR, "bad-function.mjs");
	CRASH_DIR = path.join(ROOT, "crash");
	CRASH_FUNCTION = path.join(CRASH_DIR, "crash.mjs");

	fs.mkdirSync(DIR, { recursive: true });
	fs.writeFileSync(
		path.join(DIR, "001.sql"),
		"-- INIT: t\nCREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v INTEGER) STRICT;\n" +
			"-- EXEC: setVal\nINSERT INTO t (v) VALUES ($v);\n" +
			"-- PREP: count\nSELECT COUNT(*) AS n FROM t;\n" +
			"-- PREP: addReturning\nINSERT INTO t (v) VALUES ($v) RETURNING id;",
	);
	fs.writeFileSync(BAD_FUNCTION, "export default 42;\n");
	fs.mkdirSync(CRASH_DIR, { recursive: true });
	fs.writeFileSync(path.join(CRASH_DIR, "001.sql"), "-- PREP: crashNow\nSELECT crash();");
	fs.writeFileSync(
		CRASH_FUNCTION,
		"export default () => {\n" +
			"\tAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);\n" +
			"\tprocess.exit(1);\n" +
			"};\n",
	);
	for (const { subdir, sql } of SETUP_FAILURES) {
		if (sql === undefined) continue;
		const dir = path.join(ROOT, "failures", subdir);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "001.sql"), sql);
	}
});

after(() => {
	fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("lifecycle / disposal", () => {
	test("sync Symbol.dispose closes the db (via using)", () => {
		let ref;
		{
			using sql = new SqlRiteSync({ dir: DIR });
			ref = sql;
			assert.strictEqual(sql.count.get().n, 0);
		}
		assert.throws(() => ref.count.get(), /statement has been finalized/);
	});

	test("sync constructor closes its database when posture initialization fails", (t) => {
		const db = new DatabaseSync(":memory:");
		t.mock.method(SqlRiteCore, "openDb", () => db);

		assert.throws(
			() => new SqlRiteSync({ dir: DIR, synchronous: null }),
			/synchronous must be one of/,
		);
		assertClosed(db);
	});

	test("sync open closes its database when function registration fails", async (t) => {
		const db = new DatabaseSync(":memory:");
		t.mock.method(SqlRiteCore, "openDb", () => db);

		await assert.rejects(
			() => SqlRiteSync.open({ dir: DIR, functions: BAD_FUNCTION }),
			/must have a default export that is a function/,
		);
		assertClosed(db);
	});

	for (const { stage, subdir, error } of SETUP_FAILURES) {
		test(`sync open closes its handed-off database after ${stage} fails`, async (t) => {
			const db = new DatabaseSync(":memory:");
			t.mock.method(SqlRiteCore, "openDb", () => db);

			await assert.rejects(
				() => SqlRiteSync.open({ dir: path.join(ROOT, "failures", subdir) }),
				error,
			);
			assertClosed(db);
		});
	}

	test("sync initialization surfaces both initialization and cleanup failures", () => {
		const initializationError = new Error("initialization failed");
		const cleanupError = new Error("cleanup failed");
		const db = {
			prepare() {
				throw initializationError;
			},
			close() {
				throw cleanupError;
			},
		};

		assert.throws(
			() => new SqlRiteSync({}, /** @type {any} */ (db)),
			(error) => {
				assert.ok(error instanceof AggregateError);
				assert.strictEqual(error.cause, initializationError);
				assert.deepStrictEqual(error.errors, [initializationError, cleanupError]);
				return true;
			},
		);
	});

	test("async close is idempotent", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		await sql.close();
		await sql.close(); // second close must be a no-op, not throw
	});

	test("async Symbol.asyncDispose closes the worker", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		await sql[Symbol.asyncDispose]();
		await assert.rejects(() => sql.count.get(), /closed/i);
	});

	test("async close drains a RETURNING call rerouted to the writer", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		const inserted = sql.addReturning.get({ v: 1 });
		const closing = sql.close();

		assert.strictEqual(typeof (await inserted).id, "number");
		await closing;
	});

	test("async unbindable PREP params fail at boundary without wedging close", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		await assert.rejects(
			() => sql.addReturning.get({ v: () => {} }),
			/unsupported parameter type Function for \$v/,
		);
		await sql.close();
	});

	test("async postMessage DataCloneError rejects without wedging close", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		await assert.rejects(() => sql.setVal({ v: () => {} }), { name: "DataCloneError" });
		await sql.close();
	});

	test("async close unblocks if a worker crashes while draining", async () => {
		const sql = await SqlRite.open({ dir: CRASH_DIR, functions: CRASH_FUNCTION });
		const pending = sql.crashNow.get();
		const closing = sql.close();

		await assert.rejects(pending, /Worker stopped with exit code 1/);
		await closing;
	});
});
