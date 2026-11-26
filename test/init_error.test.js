import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import SqlRite from "../SqlRite.js";

describe("SqlRite Initialization Error Handling", () => {
	let dir = "";

	before(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlrite-init-error-"));
		fs.writeFileSync(
			path.join(dir, "faulty.sql"),
			"-- INIT: faulty\nINSERT INTO non_existent_table VALUES (1);",
		);
	});

	after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("should reject readyPromise on initialization error (via open)", async () => {
		await assert.rejects(
			async () =>
				await SqlRite.open({
					path: ":memory:",
					dir,
				}),
			/no such table: non_existent_table/,
		);
	});
});
