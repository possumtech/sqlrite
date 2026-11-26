import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import SqlRite from "../../SqlRite.js";

let DIR = "";
let DB = "";
let FUNCTION_DIR = "";
let FUNCTIONS = [];

before(() => {
	DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-read-pool-"));
	DB = path.join(DIR, "pool.db");
	FUNCTION_DIR = path.join(DIR, "functions");
	FUNCTIONS = [path.join(FUNCTION_DIR, "sleep.js"), path.join(FUNCTION_DIR, "workerId.js")];
	fs.mkdirSync(FUNCTION_DIR, { recursive: true });
	fs.writeFileSync(
		path.join(DIR, "001.sql"),
		"-- INIT: t\nCREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v INTEGER) STRICT;\n" +
			"-- INIT: workers\nCREATE TABLE IF NOT EXISTS workers (id INTEGER NOT NULL) STRICT;\n" +
			"-- EXEC: recordWriter\nDELETE FROM workers; INSERT INTO workers (id) VALUES (workerId());\n" +
			"-- PREP: workerIds\nSELECT (SELECT id FROM workers LIMIT 1) AS writer, workerId() AS executing;\n" +
			"-- PREP: slow\nSELECT sleep($ms) AS waited;\n" +
			"-- PREP: quick\nSELECT 1 AS n;\n" +
			"-- PREP: itemById\nSELECT id, v FROM t WHERE id = $id;\n" +
			"-- PREP: addItem\nINSERT INTO t (id, v) VALUES ($id, $v) RETURNING id, v;",
	);
	fs.writeFileSync(
		path.join(FUNCTION_DIR, "sleep.js"),
		"export default (ms) => {\n" +
			"\tAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));\n" +
			"\treturn ms;\n" +
			"};\n",
	);
	fs.writeFileSync(
		path.join(FUNCTION_DIR, "workerId.js"),
		'import { threadId } from "node:worker_threads";\nexport default () => threadId;\n',
	);
});

after(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("async read Worker pool (#14)", () => {
	test("two readers execute blocking queries concurrently", async () => {
		const sql = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FUNCTIONS,
			readers: 2,
		});
		const started = performance.now();

		await Promise.all([sql.slow.get({ ms: 600 }), sql.slow.get({ ms: 600 })]);

		assert.ok(performance.now() - started < 1_050, "reads must occupy separate Workers");
		await sql.close();
	});

	test("least-pending dispatch bypasses a busy reader", async () => {
		const sql = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FUNCTIONS,
			readers: 2,
		});
		const short = sql.slow.get({ ms: 200 });
		const long = sql.slow.get({ ms: 1_000 });
		await short;
		await sql.quick.get(); // advances the tie cursor toward the still-busy reader

		const quick = await Promise.race([
			sql.quick.get(),
			delay(300).then(() => {
				throw new Error("quick read queued behind the busy reader");
			}),
		]);

		assert.strictEqual(quick.n, 1);
		await long;
		await sql.close();
	});

	test("default routes reads through the sole writer", async () => {
		const sql = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FUNCTIONS,
		});
		try {
			await sql.recordWriter();
			const first = await sql.workerIds.get();
			const second = await sql.workerIds.get();

			assert.strictEqual(first.executing, first.writer, "default must not create a reader");
			assert.strictEqual(second.executing, first.writer, "default must keep using the writer");
		} finally {
			await sql.close();
		}
	});

	test("readers: 1 creates a reader separate from the writer", async () => {
		const sql = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FUNCTIONS,
			readers: 1,
		});
		try {
			await sql.recordWriter();
			const ids = await sql.workerIds.get();

			assert.notStrictEqual(ids.executing, ids.writer, "reads must use the configured reader");
		} finally {
			await sql.close();
		}
	});

	test("settled empty reads do not pin dependent observations (#5)", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, functions: FUNCTIONS, readers: 1 });

		try {
			assert.deepEqual(await sql.itemById.all({ id: 1 }), []);

			await sql.addItem.get({ id: 1, v: 10 });
			assert.deepEqual(await sql.itemById.all({ id: 1 }), [{ id: 1, v: 10 }]);

			assert.strictEqual(await sql.itemById.get({ id: 2 }), undefined);

			await sql.addItem.get({ id: 2, v: 20 });
			assert.deepEqual(await sql.itemById.get({ id: 2 }), { id: 2, v: 20 });
		} finally {
			await sql.close();
		}
	});

	test("SQLITE_READONLY-rerouted PREP statements pin to the writer (#18)", async () => {
		const sql = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FUNCTIONS,
			readers: 1,
		});
		try {
			// First call hits the reader, gets SQLITE_READONLY, reroutes to writer, and pins addItem.
			const first = await sql.addItem.get({ id: 100, v: 1 });
			assert.deepStrictEqual(first, { id: 100, v: 1 });

			// Block the sole reader so any unpinned dispatch would stall behind it.
			const blockingRead = sql.slow.get({ ms: 600 });
			await delay(50);

			const second = await Promise.race([
				sql.addItem.get({ id: 101, v: 2 }),
				delay(250).then(() => {
					throw new Error("pinned RETURNING statement queued behind the busy reader");
				}),
			]);
			assert.deepStrictEqual(second, { id: 101, v: 2 });

			const third = await Promise.race([
				sql.addItem.all({ id: 102, v: 3 }),
				delay(250).then(() => {
					throw new Error("pinned RETURNING .all() queued behind the busy reader");
				}),
			]);
			assert.deepStrictEqual(third, [{ id: 102, v: 3 }]);

			await blockingRead;

			// Other read statements remain on the reader, not pinned to the writer.
			await sql.recordWriter();
			const ids = await sql.workerIds.get();
			assert.notStrictEqual(ids.executing, ids.writer);
		} finally {
			await sql.close();
		}
	});

	test("readers reuse writer-parsed PREP chunks without re-scanning disk or compiling write-only statements (#21)", async () => {
		const subRoot = path.join(DIR, "reader_lazy");
		const sqlDir = path.join(subRoot, "sql");
		const subDb = path.join(subRoot, "lazy.db");
		const dropFn = path.join(subRoot, "dropSqlDir.js");
		fs.mkdirSync(sqlDir, { recursive: true });
		fs.writeFileSync(
			dropFn,
			`import fs from "node:fs";\nexport default () => { fs.rmSync(${JSON.stringify(sqlDir)}, { recursive: true, force: true }); return 1; };\n`,
		);
		fs.writeFileSync(
			path.join(sqlDir, "001.sql"),
			"-- INIT: tempAndDrop\n" +
				"CREATE TEMP TABLE writer_only_temp (v INTEGER) STRICT;\n" +
				"SELECT dropSqlDir();\n" +
				"-- PREP: writeTemp\n" +
				"INSERT INTO writer_only_temp (v) VALUES ($v);\n" +
				"-- PREP: bigVal bigint\n" +
				"SELECT 9007199254740993 AS big;",
		);

		await using sql = await SqlRite.open({
			path: subDb,
			dir: sqlDir,
			functions: dropFn,
			readers: 2,
		});
		assert.strictEqual(
			fs.existsSync(sqlDir),
			false,
			"INIT must have removed sqlDir before readers opened",
		);

		// Write-only PREP against writer-local TEMP table works without breaking reader startup.
		assert.strictEqual((await sql.writeTemp.run({ v: 7 })).changes, 1);

		// Lazy preparation on readers preserves the bigint flag and caches compiled statements.
		for (let i = 0; i < 4; i++) {
			const row = await sql.bigVal.get();
			assert.strictEqual(row.big, 9007199254740993n);
		}
	});

	test("readers: 0 serializes PREP modes through the writer", async () => {
		const sql = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FUNCTIONS,
			readers: 0,
		});
		try {
			await sql.recordWriter();
			const ids = await sql.workerIds.get();

			assert.strictEqual(ids.executing, ids.writer, "readers: 0 must use the writer");
		} finally {
			await sql.close();
		}
	});

	test("invalid reader counts fail before opening Workers", async () => {
		await assert.rejects(
			() => SqlRite.open({ path: DB, dir: DIR, readers: 1.5 }),
			/readers must be a non-negative safe integer/,
		);
		await assert.rejects(
			() => SqlRite.open({ path: DB, dir: DIR, readers: -1 }),
			/readers must be a non-negative safe integer/,
		);
		await assert.rejects(
			() => SqlRite.open({ dir: DIR, readers: 1 }),
			/readers cannot be used with an in-memory database/,
		);
	});
});
