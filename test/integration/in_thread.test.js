import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { threadId } from "node:worker_threads";
import SqlRite from "../../SqlRite.js";
import SqlRiteCore from "../../SqlRiteCore.js";

let DIR = "";
let DB = "";
let FN = "";

before(() => {
	DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-in-thread-"));
	DB = path.join(DIR, "in_thread.db");
	FN = path.join(DIR, "threadId.mjs");
	fs.writeFileSync(
		path.join(DIR, "001.sql"),
		"-- MIGRATE: 1 base\n" +
			"CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, meta TEXT) STRICT;\n" +
			"CREATE TABLE children (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id)) STRICT;\n" +
			"-- INIT: config\n" +
			"PRAGMA cache_size = $cacheSize;\n" +
			"-- EXEC: clearItems\n" +
			"DELETE FROM children; DELETE FROM items;\n" +
			"-- TX: addPair\n" +
			"INSERT INTO items (id, label) VALUES ($id1, $l1);\n" +
			"INSERT INTO items (id, label) VALUES ($id2, $l2);\n" +
			"-- PREP: addItem\n" +
			"INSERT INTO items (label, meta) VALUES ($label, $meta) RETURNING id;\n" +
			"-- PREP: addChild\n" +
			"INSERT INTO children (item_id) VALUES ($item_id);\n" +
			"-- PREP: addBig bigint\n" +
			"INSERT INTO items (id, label) VALUES ($id, $label);\n" +
			"-- PREP: allItems\n" +
			"SELECT id, label, meta FROM items ORDER BY id;\n" +
			"-- PREP: getItem\n" +
			"SELECT id, label, meta FROM items WHERE id = $id;\n" +
			"-- PREP: execThread\n" +
			"SELECT threadId() AS tid, uuid() AS u, ('hello' REGEXP '(?i)^hel') AS matched;",
	);
	fs.writeFileSync(
		FN,
		'import { threadId } from "node:worker_threads";\nexport default () => threadId;\n',
	);
});

after(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("async in-thread mode (worker: false) (#15)", () => {
	test("runs on the calling thread while worker: true runs in a Worker", async () => {
		await using inThread = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FN,
			params: { cacheSize: -2000 },
			worker: false,
		});
		const row = await inThread.execThread.get();
		assert.strictEqual(row.tid, threadId, "worker: false must execute on calling thread");
		assert.strictEqual(row.matched, 1);
		assert.match(row.u, /^[0-9a-f-]{36}$/);

		await using threaded = await SqlRite.open({
			path: DB,
			dir: DIR,
			functions: FN,
			params: { cacheSize: -2000 },
			worker: true,
		});
		const workerRow = await threaded.execThread.get();
		assert.notStrictEqual(workerRow.tid, threadId, "worker: true must execute in a Worker");
	});

	test("supports EXEC, TX, PREP modes, bigint, and rejects with real Errors", async () => {
		await using sql = await SqlRite.open({
			dir: DIR,
			functions: FN,
			params: { cacheSize: -2000 },
			worker: false,
			readers: 0,
		});

		const { id } = await sql.addItem.get({ label: "one", meta: { ok: true } });
		assert.strictEqual(id, 1);
		assert.deepStrictEqual(
			{ ...(await sql.getItem.get({ id: 1 })) },
			{
				id: 1,
				label: "one",
				meta: '{"ok":true}',
			},
		);

		const txRes = await sql.addPair({ id1: 2, l1: "two", id2: 3, l2: "three" });
		assert.strictEqual(txRes.changes, 1);
		assert.strictEqual((await sql.allItems.all()).length, 3);

		// TX rollback on duplicate PK
		await assert.rejects(
			() => sql.addPair({ id1: 4, l1: "four", id2: 2, l2: "dup" }),
			/UNIQUE constraint failed/,
		);
		assert.strictEqual(await sql.getItem.get({ id: 4 }), undefined);

		// Foreign key and boundary errors reject as real Errors
		await assert.rejects(() => sql.addChild.run({ item_id: 999 }), /FOREIGN KEY constraint failed/);
		await assert.rejects(
			() => sql.getItem.get({ id: new Date() }),
			/unsupported parameter type Date for \$id/,
		);

		await sql.clearItems();
		assert.deepStrictEqual(await sql.allItems.all(), []);

		// bigint-flagged PREP run()
		const over = 9007199254740993n;
		const big = await sql.addBig.run({ id: over, label: "big" });
		assert.strictEqual(big.lastInsertRowid, over);
		assert.strictEqual(big.changes, 1n);
	});

	test("close is idempotent and rejects subsequent calls", async () => {
		const sql = await SqlRite.open({
			dir: DIR,
			functions: FN,
			params: { cacheSize: -2000 },
			worker: false,
		});
		await sql.close();
		await sql.close();
		await assert.rejects(() => sql.allItems.all(), /closed/i);
	});

	test("failed in-thread initialization closes its database handle", async (t) => {
		const db = new DatabaseSync(":memory:");
		t.mock.method(SqlRiteCore, "openDb", () => db);

		await assert.rejects(
			() => SqlRite.open({ dir: DIR, functions: FN, worker: false }),
			/unbound parameter \$cacheSize/,
		);
		assert.throws(() => db.exec("SELECT 1"), /database is not open/);
	});

	test("invalid worker options fail hard before opening", async () => {
		for (const worker of [null, "false", 0, 1, {}]) {
			await assert.rejects(
				() => SqlRite.open({ dir: DIR, worker: /** @type {any} */ (worker) }),
				/worker must be a boolean/,
			);
		}
		await assert.rejects(
			() => SqlRite.open({ path: DB, dir: DIR, worker: false, readers: 1 }),
			/readers cannot be used when worker is false/,
		);
	});
});
