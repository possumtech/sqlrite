import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import SqlRite, { SqlRiteSync } from "../SqlRite.js";

let DIR = "";
const OVER_2_53 = 9007199254740993n; // 2^53 + 1
const UNDER_NEG_2_53 = -9007199254740993n; // -(2^53 + 1)

before(() => {
	DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-bigint-"));
	fs.writeFileSync(
		path.join(DIR, "001.sql"),
		"-- INIT: t\nCREATE TABLE ledger (amount INTEGER NOT NULL) STRICT;\n" +
			"CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID, STRICT;\n" +
			"-- PREP: add\nINSERT INTO ledger (amount) VALUES ($amount);\n" +
			"-- PREP: addAt bigint\nINSERT INTO ledger (rowid, amount) VALUES ($rowid, $amount);\n" +
			"-- PREP: addAtReturning bigint\nINSERT INTO ledger (rowid, amount) VALUES ($rowid, $amount) RETURNING rowid;\n" +
			"-- PREP: addAtNum\nINSERT INTO ledger (rowid, amount) VALUES ($rowid, $amount);\n" +
			"-- PREP: updateAt\nUPDATE ledger SET amount = $amount WHERE rowid = $rowid;\n" +
			"-- PREP: deleteAt\nDELETE FROM ledger WHERE rowid = $rowid;\n" +
			"-- PREP: putKv\nINSERT INTO kv (k, v) VALUES ($k, $v);\n" +
			"-- EXEC: clearLedger\nDELETE FROM ledger;\n" +
			"-- TX: clearLedgerTx\nDELETE FROM ledger;\n" +
			"-- PREP: total bigint\nSELECT SUM(amount) AS total FROM ledger;\n" +
			"-- PREP: totalNum\nSELECT SUM(amount) AS total FROM ledger;",
	);
});

after(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("bigint marker (sync)", () => {
	test("a bigint PREP returns exact BigInt above 2^53", () => {
		const sql = new SqlRiteSync({ dir: DIR });
		sql.add.run({ amount: OVER_2_53 });
		const { total } = sql.total.get();
		assert.strictEqual(typeof total, "bigint");
		assert.strictEqual(total, OVER_2_53);
		sql.close();
	});

	test("a bigint-flagged run() returns lastInsertRowid as a lossless BigInt past 2^53", () => {
		const sql = new SqlRiteSync({ dir: DIR });
		const { changes, lastInsertRowid } = sql.addAt.run({ rowid: OVER_2_53, amount: 1 });
		assert.strictEqual(typeof lastInsertRowid, "bigint");
		assert.strictEqual(lastInsertRowid, OVER_2_53);
		assert.strictEqual(changes, 1n);
		sql.close();
	});

	test("an unflagged run() throws on a rowid past ±2^53 (no silent loss)", () => {
		using sql = new SqlRiteSync({ dir: DIR });
		assert.throws(
			() => sql.addAtNum.run({ rowid: OVER_2_53, amount: 1 }),
			/too large to be represented/,
		);
		assert.throws(
			() => sql.addAtNum.run({ rowid: UNDER_NEG_2_53, amount: 1 }),
			/too large to be represented/,
		);
	});

	test("stale 64-bit last_insert_rowid() does not fail subsequent unflagged writes (#17)", () => {
		using sql = new SqlRiteSync({ dir: DIR });
		const inserted = sql.addAt.run({ rowid: OVER_2_53, amount: 10 });
		assert.strictEqual(inserted.lastInsertRowid, OVER_2_53);

		// Unflagged PREP UPDATE, WITHOUT ROWID INSERT, PREP DELETE, EXEC, and TX all succeed.
		assert.deepStrictEqual(sql.updateAt.run({ rowid: OVER_2_53, amount: 20 }), {
			changes: 1,
			lastInsertRowid: 0,
		});
		assert.deepStrictEqual(sql.putKv.run({ k: "a", v: "b" }), {
			changes: 1,
			lastInsertRowid: 0,
		});
		assert.deepStrictEqual(sql.deleteAt.run({ rowid: OVER_2_53 }), {
			changes: 1,
			lastInsertRowid: 0,
		});

		// RETURNING via .get() also advances SQLite's last_insert_rowid(); unflagged EXEC/TX stay safe.
		assert.strictEqual(
			sql.addAtReturning.get({ rowid: OVER_2_53 + 1n, amount: 30 }).rowid,
			OVER_2_53 + 1n,
		);
		assert.deepStrictEqual(sql.clearLedger(), { changes: 1, lastInsertRowid: 0 });
		assert.strictEqual(
			sql.addAtReturning.get({ rowid: OVER_2_53 + 2n, amount: 40 }).rowid,
			OVER_2_53 + 2n,
		);
		assert.deepStrictEqual(sql.clearLedgerTx(), { changes: 1, lastInsertRowid: 0 });

		// A new unflagged INSERT producing an out-of-range rowid still fails hard.
		assert.throws(
			() => sql.addAtNum.run({ rowid: OVER_2_53 + 3n, amount: 50 }),
			/too large to be represented/,
		);
	});

	test("connection-wide readBigInts: true returns BigInt metadata on unflagged writes", () => {
		using sql = new SqlRiteSync({ dir: DIR, readBigInts: true });
		const ins = sql.addAtNum.run({ rowid: OVER_2_53, amount: 1 });
		assert.deepStrictEqual(ins, { changes: 1n, lastInsertRowid: OVER_2_53 });
		assert.deepStrictEqual(sql.clearLedger(), { changes: 1n, lastInsertRowid: OVER_2_53 });
	});

	test("an unmarked PREP throws on the same magnitude (no silent loss)", () => {
		const sql = new SqlRiteSync({ dir: DIR });
		sql.add.run({ amount: OVER_2_53 });
		assert.throws(() => sql.totalNum.get(), /too large to be represented/);
		sql.close();
	});
});

describe("bigint marker (async)", () => {
	test("BigInt survives the worker boundary", async () => {
		const sql = await SqlRite.open({ dir: DIR });
		await sql.add.run({ amount: OVER_2_53 });
		const { total } = await sql.total.get();
		assert.strictEqual(typeof total, "bigint");
		assert.strictEqual(total, OVER_2_53);
		await sql.close();
	});

	test("stale 64-bit last_insert_rowid() does not fail subsequent unflagged async writes (#17)", async () => {
		await using sql = await SqlRite.open({ dir: DIR });
		const inserted = await sql.addAt.run({ rowid: OVER_2_53, amount: 10 });
		assert.strictEqual(inserted.lastInsertRowid, OVER_2_53);

		assert.deepStrictEqual(await sql.updateAt.run({ rowid: OVER_2_53, amount: 20 }), {
			changes: 1,
			lastInsertRowid: 0,
		});
		assert.deepStrictEqual(await sql.clearLedger(), { changes: 1, lastInsertRowid: 0 });
		assert.deepStrictEqual(await sql.clearLedgerTx(), { changes: 0, lastInsertRowid: 0 });

		await assert.rejects(
			() => sql.addAtNum.run({ rowid: OVER_2_53 + 1n, amount: 1 }),
			/too large to be represented/,
		);
	});
});
