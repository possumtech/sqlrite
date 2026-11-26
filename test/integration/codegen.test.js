import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const CODEGEN = path.resolve("scripts/codegen.js");
const TSC = path.resolve("node_modules/.bin/tsc");
let DIR = "";

before(() => {
	DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-codegen-"));
	fs.mkdirSync(`${DIR}/gen/sql`, { recursive: true });
	fs.mkdirSync(`${DIR}/gen/migrations`, { recursive: true });
	fs.mkdirSync(`${DIR}/base`, { recursive: true });
	fs.writeFileSync(
		`${DIR}/gen/sql/001.sql`,
		"-- PREP: findUser bigint\nSELECT * FROM users WHERE id = $id AND role = :role;\n" +
			"-- PREP: byIndex\nSELECT $1 AS n;\n" +
			"-- EXEC: vacuumDb\nVACUUM;\n" +
			"-- EXEC: insertKv\nINSERT INTO kv (k, v) VALUES ($key, $val);\n" +
			"-- TX: moveFunds\nUPDATE a SET bal = bal - $amt WHERE id = $from;\nUPDATE a SET bal = bal + $amt WHERE id = $to;\n" +
			"-- TX: resetCounters\nUPDATE counters SET n = 0;",
	);
	fs.writeFileSync(
		`${DIR}/gen/migrations/002.sql`,
		"-- PREP: currentVersion\nPRAGMA user_version;",
	);
});

after(() => fs.rmSync(DIR, { recursive: true, force: true }));

describe("codegen CLI", () => {
	test("--base emits the static surface with a loose index signature", async () => {
		await run(process.execPath, [CODEGEN, "--base"], { cwd: `${DIR}/base` });
		const dts = fs.readFileSync(`${DIR}/base/SqlRite.d.ts`, "utf8");
		assert.match(dts, /export default class SqlRite \{/);
		assert.match(dts, /export class SqlRiteSync \{/);
		assert.match(dts, /static open\(options\?: SqlRiteOptions\): Promise<SqlRite>;/);
		assert.match(dts, /worker\?: boolean;/);
		assert.match(dts, /Read-only Workers per file-backed async instance \(default 0\)\./);
		assert.match(dts, /Total Workers are `1 \+ readers`;/);
		assert.match(dts, /readers\?: number;/);
		assert.match(dts, /OFF can corrupt after an OS crash or power loss/);
		assert.match(dts, /synchronous\?: "OFF" \| "NORMAL" \| "FULL" \| "EXTRA";/);
		assert.match(
			dts,
			/export type SqlRiteParamArgs<P> = Record<string, never> extends P \? \[params\?: P] : \[params: P];/,
		);
		assert.match(dts, /\[method: string\]: any;/);
		assert.match(dts, /\[Symbol\.asyncDispose\]\(\): Promise<void>;/);
		assert.match(dts, /\n\}\n\nexport interface SqlRiteResult/);
		assert.doesNotMatch(dts, /findUser/, "base output must not contain scanned methods");
	});

	test("--base emits the sync and core entry types alongside", async () => {
		const sync = fs.readFileSync(`${DIR}/base/SqlRiteSync.d.ts`, "utf8");
		const core = fs.readFileSync(`${DIR}/base/SqlRiteCore.d.ts`, "utf8");
		assert.match(sync, /export \{ SqlRiteSync as default \} from "\.\/SqlRite\.js";/);
		assert.match(core, /export default class SqlRiteCore \{/);
		assert.match(
			core,
			/static template\(sql: string, params\?: Record<string, unknown>, context\?: string\): string;/,
		);
		assert.match(
			core,
			/static extractParams\(sql: string, templateOnly\?: boolean\): SqlParam\[];/,
		);
	});

	test("scanning .sql emits exact method & named-parameter types and drops the index signature (#19)", async () => {
		await run(process.execPath, [CODEGEN], { cwd: `${DIR}/gen` });
		const dts = fs.readFileSync(`${DIR}/gen/SqlRite.d.ts`, "utf8");
		assert.match(
			dts,
			/findUser: SqlRiteBigIntPreparedStatements<Record<string, unknown>, \{ id: unknown; role: unknown }>;/,
		);
		assert.match(
			dts,
			/byIndex: SqlRitePreparedStatements<Record<string, unknown>, \{ "1": unknown }>;/,
		);
		assert.match(dts, /all<R = T>\(\.\.\.args: SqlRiteParamArgs<P>\): Promise<R\[]>;/);
		assert.match(dts, /get<R = T>\(\.\.\.args: SqlRiteParamArgs<P>\): Promise<R \| undefined>;/);
		assert.match(dts, /vacuumDb\(params\?: Record<string, never>\): Promise<SqlRiteResult>;/);
		assert.match(
			dts,
			/insertKv\(params: \{ key: unknown; val: unknown }\): Promise<SqlRiteResult>;/,
		);
		assert.match(
			dts,
			/moveFunds\(params: \{ amt: unknown; from: unknown; to: unknown }\): SqlRiteResult;/,
		);
		assert.match(dts, /resetCounters\(params\?: Record<string, never>\): SqlRiteResult;/);
		assert.doesNotMatch(
			dts,
			/\[method: string\]/,
			"generated types must be strict — no index signature",
		);
	});

	test("multiple directory arguments generate one exact method surface", async () => {
		await run(process.execPath, [CODEGEN, "sql", "migrations"], { cwd: `${DIR}/gen` });
		const dts = fs.readFileSync(`${DIR}/gen/SqlRite.d.ts`, "utf8");
		assert.match(
			dts,
			/findUser: SqlRiteBigIntPreparedStatements<Record<string, unknown>, \{ id: unknown; role: unknown }>;/,
		);
		assert.match(
			dts,
			/currentVersion: SqlRitePreparedStatements<Record<string, unknown>, Record<string, never>>;/,
		);
	});

	test("generated types enforce exact method and parameter keys under tsc (#19)", async () => {
		const checkDir = `${DIR}/gen`;
		fs.writeFileSync(
			`${checkDir}/check.ts`,
			`import type SqlRite from "./SqlRite.js";
import type { SqlRiteSync } from "./SqlRite.js";

interface User { id: bigint; name: string }
interface Meta { theme: string }
declare const db: SqlRite;
declare const sync: SqlRiteSync;
const meta: Meta = { theme: "dark" };

// Valid calls (including plain interfaces without index signatures)
const _u: Promise<User | undefined> = db.findUser.get<User>({ id: 1n, role: meta });
const _v = db.currentVersion.get();
const _v2 = db.currentVersion.get({});
const _idx = db.byIndex.get({ "1": 42 });
const _vac = db.vacuumDb();
const _vac2 = db.vacuumDb({});
const _kv = db.insertKv({ key: "a", val: "b" });
const _tx = sync.moveFunds({ amt: 10, from: 1, to: 2 });
const _tx0 = sync.resetCounters();
void [_u, _v, _v2, _idx, _vac, _vac2, _kv, _tx, _tx0];

// @ts-expect-error missing required params object on PREP
db.findUser.get();
// @ts-expect-error missing required key on PREP
db.findUser.get({ id: 1 });
// @ts-expect-error typo/extra key on PREP
db.findUser.get({ id: 1, role: "admin", extra: true });
// @ts-expect-error extra key on zero-param PREP
db.currentVersion.get({ typo: 1 });
// @ts-expect-error missing required params on EXEC
db.insertKv();
// @ts-expect-error missing required key on EXEC
db.insertKv({ key: "only" });
// @ts-expect-error extra key on zero-param EXEC
db.vacuumDb({ typo: 1 });
// @ts-expect-error missing required key on TX
sync.moveFunds({ amt: 10, from: 1 });
// @ts-expect-error extra key on zero-param TX
sync.resetCounters({ typo: 1 });
// @ts-expect-error unknown method name
db.noSuchMethod();
`,
		);
		fs.writeFileSync(
			`${checkDir}/tsconfig.json`,
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					module: "nodenext",
					moduleResolution: "nodenext",
					target: "esnext",
					skipLibCheck: true,
				},
				include: ["SqlRite.d.ts", "check.ts"],
			}),
		);
		await run(TSC, ["-p", `${checkDir}/tsconfig.json`]);

		// Shipped --base declarations (including SqlRiteSync.d.ts and SqlRiteCore.d.ts) compile cleanly too.
		fs.writeFileSync(
			`${DIR}/base/tsconfig.json`,
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					module: "nodenext",
					moduleResolution: "nodenext",
					target: "esnext",
					types: ["node"],
					typeRoots: [path.resolve("node_modules/@types")],
					skipLibCheck: true,
				},
				include: ["SqlRite.d.ts", "SqlRiteSync.d.ts", "SqlRiteCore.d.ts"],
			}),
		);
		await run(TSC, ["-p", `${DIR}/base/tsconfig.json`]);
	});

	test("overwritten duplicate tag names emit only the winning declaration", async () => {
		const dupRoot = `${DIR}/dup`;
		fs.mkdirSync(`${dupRoot}/sql`, { recursive: true });
		fs.writeFileSync(
			`${dupRoot}/sql/001.sql`,
			"-- PREP: over\nSELECT 1;\n-- EXEC: over\nSELECT 2;",
		);
		await run(process.execPath, [CODEGEN], { cwd: dupRoot });
		const dts = fs.readFileSync(`${dupRoot}/SqlRite.d.ts`, "utf8");
		assert.doesNotMatch(dts, /over: SqlRite/);
		assert.strictEqual((dts.match(/\bover\(/g) ?? []).length, 2);
	});
});
