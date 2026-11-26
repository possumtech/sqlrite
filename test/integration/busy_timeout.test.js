import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import SqlRite, { SqlRiteSync } from "../../SqlRite.js";

// Two connections on one file DB: a sync holder takes the write lock via a
// -- TX-free BEGIN IMMEDIATE EXEC tag, an async facade (own Worker, own
// connection) writes against it. This is the contention the busy_timeout
// default exists for — a single-connection suite cannot exercise it.
let DIR = "";
let DB = "";
let SLEEP_FN = "";

before(() => {
	DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-busy-"));
	DB = path.join(DIR, "contention.db");
	SLEEP_FN = path.join(DIR, "sleep.js");
	fs.writeFileSync(
		SLEEP_FN,
		"export default (ms) => {\n" +
			"\tAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));\n" +
			"\treturn ms;\n" +
			"};\n",
	);
	fs.writeFileSync(
		path.join(DIR, "001.sql"),
		"-- INIT: t\nCREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v INTEGER) STRICT;\n" +
			"-- EXEC: lock\nBEGIN IMMEDIATE;\n" +
			"-- EXEC: lockAndWrite\nBEGIN IMMEDIATE; INSERT INTO t (v) VALUES ($v);\n" +
			"-- EXEC: unlock\nCOMMIT;\n" +
			"-- EXEC: sleepAndUnlock\nSELECT sleep($ms); COMMIT;\n" +
			"-- TX: readThenWrite\nSELECT COUNT(*) FROM t;\nINSERT INTO t (v) VALUES ((SELECT COALESCE(MAX(v), 0) + 1 FROM t));\n" +
			"-- PREP: put\nINSERT INTO t (v) VALUES ($v);\n" +
			"-- PREP: putReturning\nINSERT INTO t (v) VALUES ($v) RETURNING id;\n" +
			"-- PREP: updateReturning\nUPDATE t SET v = $v WHERE id = $id RETURNING id, v;\n" +
			"-- PREP: deleteReturning\nDELETE FROM t WHERE id = $id RETURNING id, v;\n" +
			"-- PREP: count\nSELECT COUNT(*) AS n FROM t;\n" +
			"-- PREP: maxVal\nSELECT MAX(v) AS v FROM t;",
	);
});

after(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("busy_timeout across connections", () => {
	test("default busy_timeout waits out a held write lock instead of SQLITE_BUSY", async () => {
		const holder = new SqlRiteSync({ path: DB, dir: DIR });
		const writer = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });

		holder.lock();
		let released = false;
		const pending = writer.put.run({ v: 1 }).then((result) => ({ result, released }));
		await delay(300);
		released = true;
		holder.unlock();

		const { result, released: seenAtResolve } = await pending;
		assert.strictEqual(seenAtResolve, true, "write must not complete while the lock is held");
		assert.strictEqual(result.changes, 1);

		await writer.close();
		holder.close();
	});

	test("reads bypass a writer waiting on the write lock", async () => {
		const holder = new SqlRiteSync({ path: DB, dir: DIR });
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		const before = (await sql.count.get()).n;

		holder.lock();
		const pendingWrite = sql.put.run({ v: 3 });
		try {
			const read = await Promise.race([
				sql.count.get(),
				delay(500).then(() => {
					throw new Error("read queued behind the blocked writer");
				}),
			]);
			assert.strictEqual(read.n, before, "reader must observe the last committed WAL snapshot");
		} finally {
			holder.unlock();
			await pendingWrite;
			await sql.close();
			holder.close();
		}
	});

	test("get/all preserve mutation results by rerouting RETURNING statements", async () => {
		const sql = await SqlRite.open({ path: DB, dir: DIR, readers: 1 });
		const before = (await sql.count.get()).n;

		const inserted = await sql.putReturning.get({ v: 4 });
		assert.strictEqual(typeof inserted.id, "number");
		assert.deepStrictEqual(await sql.updateReturning.all({ id: inserted.id, v: 5 }), [
			{ id: inserted.id, v: 5 },
		]);
		assert.deepStrictEqual(await sql.deleteReturning.get({ id: inserted.id }), {
			id: inserted.id,
			v: 5,
		});
		assert.strictEqual((await sql.count.get()).n, before);

		await sql.close();
	});

	test("timeout: 0 restores immediate SQLITE_BUSY", async () => {
		const holder = new SqlRiteSync({ path: DB, dir: DIR });
		const writer = await SqlRite.open({ path: DB, dir: DIR, readers: 1, timeout: 0 });

		holder.lock();
		await assert.rejects(() => writer.put.run({ v: 2 }), /database is locked/);
		holder.unlock();

		await writer.close();
		holder.close();
	});

	test("read-then-write -- TX waits out a concurrent writer via BEGIN IMMEDIATE (async & sync) (#16)", async () => {
		// Async TX waiting on a sync writer: a deferred BEGIN would take a shared read lock
		// on the leading SELECT and fail with immediate SQLITE_BUSY on the write upgrade.
		const syncHolder = new SqlRiteSync({ path: DB, dir: DIR });
		const asyncWriter = await SqlRite.open({ path: DB, dir: DIR });
		try {
			syncHolder.lockAndWrite({ v: 100 });
			let released = false;
			const pending = asyncWriter.readThenWrite().then((result) => ({ result, released }));
			await delay(200);
			released = true;
			syncHolder.unlock();

			const { result, released: seenAtResolve } = await pending;
			assert.strictEqual(seenAtResolve, true, "TX must wait for the concurrent writer to commit");
			assert.strictEqual(result.changes, 1);
			assert.strictEqual((await asyncWriter.maxVal.get()).v, 101);
		} finally {
			await asyncWriter.close();
			syncHolder.close();
		}

		// Sync TX waiting on a Worker writer: guarantees SqlRiteSync also uses BEGIN IMMEDIATE.
		const asyncHolder = await SqlRite.open({ path: DB, dir: DIR, functions: SLEEP_FN });
		const syncWriter = new SqlRiteSync({ path: DB, dir: DIR });
		try {
			await asyncHolder.lockAndWrite({ v: 200 });
			const releasing = asyncHolder.sleepAndUnlock({ ms: 200 });
			// Flush the async postMessage microtask so the Worker starts its sleep+COMMIT
			// before syncWriter blocks the calling thread inside busy_timeout.
			await delay(20);
			const result = syncWriter.readThenWrite();
			await releasing;

			assert.strictEqual(result.changes, 1);
			assert.strictEqual(syncWriter.maxVal.get().v, 201);
		} finally {
			syncWriter.close();
			await asyncHolder.close();
		}
	});
});
