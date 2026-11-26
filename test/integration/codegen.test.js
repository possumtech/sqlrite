import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const CODEGEN = path.resolve("scripts/codegen.js");
let DIR = "";

before(() => {
	DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-codegen-"));
	fs.mkdirSync(`${DIR}/gen/sql`, { recursive: true });
	fs.mkdirSync(`${DIR}/gen/migrations`, { recursive: true });
	fs.mkdirSync(`${DIR}/base`, { recursive: true });
	fs.writeFileSync(
		`${DIR}/gen/sql/001.sql`,
		"-- PREP: findUser bigint\nSELECT * FROM users WHERE id = $id;\n" +
			"-- EXEC: vacuumDb\nVACUUM;\n" +
			"-- TX: moveFunds\nUPDATE a SET b = 1;",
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
	});

	test("scanning .sql emits exact method types and drops the index signature", async () => {
		await run(process.execPath, [CODEGEN], { cwd: `${DIR}/gen` });
		const dts = fs.readFileSync(`${DIR}/gen/SqlRite.d.ts`, "utf8");
		assert.match(dts, /findUser: SqlRiteBigIntPreparedStatements;/);
		assert.match(dts, /all<R = T>\(params\?: P\): Promise<R\[]>;/);
		assert.match(dts, /get<R = T>\(params\?: P\): Promise<R \| undefined>;/);
		assert.match(dts, /vacuumDb\(params\?: Record<string, unknown>\): Promise<SqlRiteResult>;/);
		assert.match(dts, /moveFunds\(params\?: Record<string, unknown>\): SqlRiteResult;/);
		assert.doesNotMatch(
			dts,
			/\[method: string\]/,
			"generated types must be strict — no index signature",
		);
	});

	test("multiple directory arguments generate one exact method surface", async () => {
		await run(process.execPath, [CODEGEN, "sql", "migrations"], { cwd: `${DIR}/gen` });
		const dts = fs.readFileSync(`${DIR}/gen/SqlRite.d.ts`, "utf8");
		assert.match(dts, /findUser: SqlRiteBigIntPreparedStatements;/);
		assert.match(dts, /currentVersion: SqlRitePreparedStatements;/);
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
