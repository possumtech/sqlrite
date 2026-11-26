import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import SqlRite, { SqlRiteSync } from "../SqlRite.js";

let ROOT = "";
let SQL_DIR = "";
let DB_FN_DIR = "";

before(() => {
	ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-main-"));
	SQL_DIR = path.join(ROOT, "sql");
	DB_FN_DIR = path.join(ROOT, "db_fn");

	fs.mkdirSync(SQL_DIR, { recursive: true });
	fs.writeFileSync(
		path.join(SQL_DIR, "001-init.sql"),
		"-- INIT: createEmployees\nCREATE TABLE IF NOT EXISTS employees (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, position TEXT NOT NULL, salary REAL NOT NULL);\n" +
			"-- INIT: createEquipment\nCREATE TABLE equipment (id INTEGER PRIMARY KEY, employee_id INTEGER, name TEXT, FOREIGN KEY(employee_id) REFERENCES employees(id));\n" +
			"-- EXEC: createSyncTest\nCREATE TABLE sync_test (id INTEGER);\n" +
			"-- EXEC: insertSyncTest\nINSERT INTO sync_test VALUES (1);\n" +
			"-- EXEC: createAsyncTest\nCREATE TABLE async_test (id INTEGER);",
	);
	fs.writeFileSync(
		path.join(SQL_DIR, "002-data.sql"),
		"-- PREP: addEmployee\nINSERT INTO employees (name, position, salary) VALUES ($name, $position, $salary);\n" +
			"-- PREP: addEquipment\nINSERT INTO equipment (employee_id, name) VALUES ($employee_id, $name);\n" +
			"-- PREP: getPositions\nSELECT name, position FROM employees;\n-- PREP: getHighestPaidEmployee\nSELECT * FROM employees ORDER BY salary DESC LIMIT 1;\n-- EXEC: deleteTable\nDROP TABLE IF EXISTS sync_test;",
	);

	fs.mkdirSync(DB_FN_DIR, { recursive: true });
	fs.writeFileSync(
		path.join(DB_FN_DIR, "double.js"),
		"export const deterministic = true;\nexport default (x) => x * 2;\n",
	);
	fs.writeFileSync(
		path.join(DB_FN_DIR, "greet.js"),
		`export default (name) => \`hello \${name}\`;\n`,
	);
});

after(() => {
	fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("SqlRiteSync", () => {
	let sql;

	before(() => {
		sql = new SqlRiteSync({ dir: SQL_DIR });
	});

	test("initialization and INIT chunks", () => {
		const res = sql.getPositions.all();
		assert.ok(Array.isArray(res));
	});

	test("enforces foreign key constraints", () => {
		assert.throws(
			() => sql.addEquipment.run({ employee_id: 999, name: "Laptop" }),
			/FOREIGN KEY constraint failed/,
		);
	});

	test("EXEC methods", () => {
		sql.createSyncTest();
		sql.insertSyncTest();
		sql.deleteTable();
	});

	test("PREP methods (all, get, run)", () => {
		sql.addEmployee.run({
			name: "Sync User",
			position: "Dev",
			salary: 50000,
		});
		const res = sql.getPositions.all();
		assert.ok(res.some((e) => e.name === "Sync User"));
	});

	test("close()", () => {
		sql.close();
	});
});

describe("SqlRite (Async)", () => {
	test("Should throw if initialized via new SqlRite()", () => {
		assert.throws(() => new SqlRite(), /SqlRite must be initialized using SqlRite.open/);
	});

	test("enforces foreign key constraints", async () => {
		const sql = await SqlRite.open({ dir: SQL_DIR });
		await assert.rejects(
			async () => await sql.addEquipment.run({ employee_id: 999, name: "Laptop" }),
			/FOREIGN KEY constraint failed/,
		);
		await sql.close();
	});

	test("errors cross the worker boundary as real Errors", async () => {
		const sql = await SqlRite.open({ dir: SQL_DIR });
		const err = await sql.addEquipment.run({ employee_id: 999, name: "X" }).catch((e) => e);
		assert.ok(err instanceof Error, "rejection must be an Error instance");
		assert.match(err.message, /FOREIGN KEY constraint failed/);
		assert.match(err.stack, /SqlWorker\.js/, "worker stack must survive the clone");
		await sql.close();
	});

	test("READY signal and methods setup (via open)", async () => {
		const sql = await SqlRite.open({ dir: SQL_DIR });
		assert.strictEqual(typeof sql.addEmployee.run, "function");
		await sql.close();
	});

	test("PREP methods", async () => {
		const sql = await SqlRite.open({ dir: SQL_DIR });
		await sql.addEmployee.run({
			name: "Async User",
			position: "Lead",
			salary: 90000,
		});
		const res = await sql.getPositions.all();
		assert.ok(res.some((e) => e.name === "Async User"));
		await sql.close();
	});

	test("EXEC methods", async () => {
		const sql = await SqlRite.open({ dir: SQL_DIR });
		await sql.createAsyncTest();
		await sql.close();
	});

	test("close()", async () => {
		const sql = await SqlRite.open({ dir: SQL_DIR });
		await sql.close();
	});
});

test("REGEXP function", () => {
	const dir = path.join(ROOT, "sql_regex");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: createItems\nCREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;\n" +
			"-- PREP: addItem\nINSERT INTO items (name) VALUES ($name);\n" +
			"-- PREP: findByRegex\nSELECT name FROM items WHERE name REGEXP $pattern ORDER BY name;",
	);

	using sql = new SqlRiteSync({ dir });
	sql.addItem.run({ name: "alice" });
	sql.addItem.run({ name: "bob" });
	sql.addItem.run({ name: "alicia" });
	sql.addItem.run({ name: "charlie" });

	const matches = sql.findByRegex.all({ pattern: "^ali" });
	assert.strictEqual(matches.length, 2);
	assert.strictEqual(matches[0].name, "alice");
	assert.strictEqual(matches[1].name, "alicia");

	const none = sql.findByRegex.all({ pattern: "^zzz" });
	assert.strictEqual(none.length, 0);
});

test("REGEXP yields NULL when either operand is NULL", () => {
	const dir = path.join(ROOT, "sql_regex_null");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- PREP: match\nSELECT $subject REGEXP $pattern AS r;",
	);

	using sql = new SqlRiteSync({ dir });
	// a NULL pattern must not compile to /null/ and match the literal text "null"
	assert.strictEqual(sql.match.get({ subject: "null", pattern: null }).r, null);
	assert.strictEqual(sql.match.get({ subject: null, pattern: "^a" }).r, null);
	assert.strictEqual(sql.match.get({ subject: "abc", pattern: "^a" }).r, 1);
});

test("REGEXP inline flags", () => {
	const dir = path.join(ROOT, "sql_regex_flags");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: createItems\nCREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL) STRICT;\n" +
			"-- PREP: addItem\nINSERT INTO items (name) VALUES ($name);\n" +
			"-- PREP: findByRegex\nSELECT name FROM items WHERE name REGEXP $pattern ORDER BY name;",
	);

	using sql = new SqlRiteSync({ dir });
	sql.addItem.run({ name: "Alice" });
	sql.addItem.run({ name: "alicia" });
	sql.addItem.run({ name: "BOB" });

	const names = (pattern) => sql.findByRegex.all({ pattern }).map((r) => r.name);

	// default is case-sensitive: only lowercase "alicia" starts with "ali"
	assert.deepStrictEqual(names("^ali"), ["alicia"]);
	// (?i) makes it case-insensitive: "Alice" (binary-sorts first) and "alicia"
	assert.deepStrictEqual(names("(?i)^ali"), ["Alice", "alicia"]);
	// multiple flags parse together
	assert.deepStrictEqual(names("(?im)^bob$"), ["BOB"]);
	// a native non-capturing group is not mistaken for a flag prefix
	assert.deepStrictEqual(names("(?:al)ic"), ["alicia"]);
	// g is inert for a boolean match (lastIndex reset each row): identical to no flag
	assert.deepStrictEqual(names("(?g)ali"), names("ali"));
	// y (sticky) is pinned to position 0: "alicia" starts with "ali" -> matches
	assert.deepStrictEqual(names("(?y)ali"), ["alicia"]);
	// ...but "lic" is mid-string in both names, so sticky anchoring finds nothing
	assert.deepStrictEqual(names("lic"), ["Alice", "alicia"]);
	assert.deepStrictEqual(names("(?y)lic"), []);
	// genuinely invalid flags still fail hard (RegExp constructor rejects them)
	assert.throws(() => names("(?z)ali"), /Invalid flags/);
});

test("REGEXP pattern cache is bounded (LRU eviction keeps matching correct)", () => {
	const dir = path.join(ROOT, "sql_regex_lru");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- PREP: match\nSELECT $subject REGEXP $pattern AS r;",
	);

	using sql = new SqlRiteSync({ dir });
	// overflow the 256-entry bound with distinct runtime patterns
	for (let i = 0; i < 300; i++) {
		assert.strictEqual(sql.match.get({ subject: `x${i}`, pattern: `^x${i}$` }).r, 1);
	}
	// evicted long ago — recompiles and still matches; recent entry hits the cache
	assert.strictEqual(sql.match.get({ subject: "x0", pattern: "^x0$" }).r, 1);
	assert.strictEqual(sql.match.get({ subject: "x299", pattern: "^x299$" }).r, 1);
});

test("uuid() function", () => {
	const dir = path.join(ROOT, "sql_uuid");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: createTokens\nCREATE TABLE tokens (id TEXT PRIMARY KEY DEFAULT (uuid()), label TEXT NOT NULL) STRICT;\n" +
			"-- PREP: addToken\nINSERT INTO tokens (label) VALUES ($label) RETURNING id;\n" +
			"-- PREP: getToken\nSELECT * FROM tokens WHERE id = $id;",
	);

	using sql = new SqlRiteSync({ dir });
	const { id } = sql.addToken.get({ label: "first" });
	assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

	const { id: id2 } = sql.addToken.get({ label: "second" });
	assert.notStrictEqual(id, id2);

	const row = sql.getToken.get({ id });
	assert.strictEqual(row.label, "first");
});

test("INIT params templating", () => {
	const dir = path.join(ROOT, "sql_init_params");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: configure\nPRAGMA cache_size = $cacheSize;\n" +
			"-- PREP: getCacheSize\nPRAGMA cache_size;",
	);
	using sql = new SqlRiteSync({
		dir,
		params: { cacheSize: 5000 },
	});
	const row = sql.getCacheSize.get();
	assert.strictEqual(row.cache_size, 5000);
});

test("EXEC params templating", () => {
	const dir = path.join(ROOT, "sql_exec_params");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: createTable\nCREATE TABLE kv (key TEXT, val TEXT) STRICT;\n" +
			"-- EXEC: insertKv\nINSERT INTO kv VALUES ($key, $val);\n" +
			"-- PREP: getAll\nSELECT * FROM kv;",
	);
	using sql = new SqlRiteSync({ dir });
	sql.insertKv({ key: "name", val: "Alice" });
	sql.insertKv({ key: "role", val: "O'Brien" });
	const rows = sql.getAll.all();
	assert.strictEqual(rows.length, 2);
	assert.strictEqual(rows[0].val, "Alice");
	assert.strictEqual(rows[1].val, "O'Brien");
	// a missing param must throw at the boundary, not silently insert NULL
	assert.throws(() => sql.insertKv({ key: "only" }), /unbound parameter \$val in EXEC insertKv/);
	assert.strictEqual(sql.getAll.all().length, 2, "the failed call must not have written");
});

test("EXEC params templating (async)", async () => {
	const dir = path.join(ROOT, "sql_exec_async");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: createTable\nCREATE TABLE kv (key TEXT, val TEXT) STRICT;\n" +
			"-- EXEC: insertKv\nINSERT INTO kv VALUES ($key, $val);\n" +
			"-- PREP: getAll\nSELECT * FROM kv;",
	);
	await using sql = await SqlRite.open({ dir });
	await sql.insertKv({ key: "x", val: "y" });
	const rows = await sql.getAll.all();
	assert.strictEqual(rows.length, 1);
	assert.strictEqual(rows[0].key, "x");
});

test("custom functions (sync via open)", async () => {
	const dir = path.join(ROOT, "sql_fn");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: t\nCREATE TABLE t (val INTEGER) STRICT;\n" +
			"-- PREP: getDouble\nSELECT double($x) as result;",
	);
	using sql = await SqlRiteSync.open({ dir, functions: [path.join(DB_FN_DIR, "double.js")] });
	const row = sql.getDouble.get({ x: 5 });
	assert.strictEqual(row.result, 10);
});

test("custom functions (async)", async () => {
	const dir = path.join(ROOT, "sql_fn2");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: t\nCREATE TABLE t (val TEXT) STRICT;\n" +
			"-- PREP: getGreeting\nSELECT greet($name) as result;",
	);
	await using sql = await SqlRite.open({ dir, functions: [path.join(DB_FN_DIR, "greet.js")] });
	const row = await sql.getGreeting.get({ name: "world" });
	assert.strictEqual(row.result, "hello world");
});

test("custom functions (multiple + single string)", async () => {
	const dir3 = path.join(ROOT, "sql_fn3");
	fs.mkdirSync(dir3, { recursive: true });
	fs.writeFileSync(
		path.join(dir3, "001.sql"),
		"-- INIT: t\nCREATE TABLE t (id INTEGER) STRICT;\n" +
			"-- PREP: testBoth\nSELECT double($x) as d, greet($name) as g;",
	);
	using sql = await SqlRiteSync.open({
		dir: dir3,
		functions: [path.join(DB_FN_DIR, "double.js"), path.join(DB_FN_DIR, "greet.js")],
	});
	const row = sql.testBoth.get({ x: 3, name: "test" });
	assert.strictEqual(row.d, 6);
	assert.strictEqual(row.g, "hello test");

	// Single string form
	const dir4 = path.join(ROOT, "sql_fn4");
	fs.mkdirSync(dir4, { recursive: true });
	fs.writeFileSync(path.join(dir4, "001.sql"), "-- PREP: getD\nSELECT double($x) as result;");
	using sql2 = await SqlRiteSync.open({ dir: dir4, functions: path.join(DB_FN_DIR, "double.js") });
	assert.strictEqual(sql2.getD.get({ x: 7 }).result, 14);
});

test("PREP fails hard on omitted named parameters across sync and async (#20)", async () => {
	const dir = path.join(ROOT, "sql_prep_required");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "001.sql"),
		"-- INIT: t\nCREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT) STRICT;\n" +
			"-- PREP: addUser\nINSERT INTO users (name, role) VALUES ($name, :role);\n" +
			"-- PREP: findUser\nSELECT id, name, role FROM users WHERE id = @id;\n" +
			"-- PREP: listUsers\nSELECT id, name, role FROM users ORDER BY id;",
	);

	// Sync facade
	using syncSql = new SqlRiteSync({ dir });
	assert.throws(
		() => syncSql.addUser.run({ name: "Alice" }),
		/unbound parameter :role in PREP addUser/,
	);
	assert.throws(() => syncSql.findUser.get(), /unbound parameter @id in PREP findUser/);
	assert.throws(() => syncSql.findUser.all({}), /unbound parameter @id in PREP findUser/);
	assert.strictEqual(syncSql.listUsers.all().length, 0, "failed run must not have mutated DB");
	// Explicit null binds SQL NULL; prefixed keys satisfy the check
	syncSql.addUser.run({ $name: "Alice", ":role": null });
	assert.strictEqual(syncSql.findUser.get({ "@id": 1 }).role, null);

	// Async Worker facade
	await using asyncSql = await SqlRite.open({ dir });
	await assert.rejects(
		() => asyncSql.addUser.run({ name: "Bob" }),
		/unbound parameter :role in PREP addUser/,
	);
	await assert.rejects(() => asyncSql.findUser.get(), /unbound parameter @id in PREP findUser/);
	await assert.rejects(() => asyncSql.findUser.all({}), /unbound parameter @id in PREP findUser/);
	assert.strictEqual((await asyncSql.listUsers.all()).length, 0);
	await asyncSql.addUser.run({ name: "Bob", role: null });
	assert.strictEqual((await asyncSql.findUser.get({ id: 1 })).role, null);

	// Async in-thread facade (worker: false)
	await using inThreadSql = await SqlRite.open({ dir, worker: false });
	await assert.rejects(
		() => inThreadSql.addUser.run({ name: "Carol" }),
		/unbound parameter :role in PREP addUser/,
	);
	await inThreadSql.addUser.run({ name: "Carol", role: null });
	assert.strictEqual((await inThreadSql.findUser.get({ id: 1 })).role, null);
});

test("Multi-directory support", () => {
	const dir2 = path.join(ROOT, "sql2");
	fs.mkdirSync(dir2, { recursive: true });
	fs.writeFileSync(path.join(dir2, "extra.sql"), "-- PREP: extra\nSELECT 1 as val;");
	using sql = new SqlRiteSync({ dir: [SQL_DIR, dir2] });
	const res = sql.extra.get();
	assert.strictEqual(res.val, 1);
});
