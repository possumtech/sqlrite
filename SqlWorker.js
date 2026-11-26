import { parentPort, workerData } from "node:worker_threads";
import SqlRiteCore from "./SqlRiteCore.js";

const port = /** @type {import("node:worker_threads").MessagePort} */ (parentPort);

const { options, readOnly = false, preps } = workerData;
const effectiveOptions = readOnly ? { ...options, readOnly: true } : options;
const db = SqlRiteCore.openDb(effectiveOptions);

SqlRiteCore.initDb(db, effectiveOptions);
await SqlRiteCore.registerFunctions(db, options.functions);

const stmts = new Map();
const prepDefs = new Map();
const prepBigints = new Map();
const execs = new Map();
const txs = new Map();
/** @type {import("node:sqlite").StatementSync | undefined} */
let meta;

if (readOnly) {
	// Readers receive parsed PREP chunks from the writer (no redundant disk scan)
	// and compile statements lazily on first .get()/.all() so write-only statements
	// are never prepared on read-only connections.
	for (const prep of preps) {
		prepDefs.set(prep.name, prep);
	}
	port.postMessage({ type: "READY" });
} else {
	const readBigInts = Boolean(options.readBigInts);
	meta = SqlRiteCore.prepareMeta(db);
	const chunks = SqlRiteCore.loadChunks(options);

	SqlRiteCore.applyMigrations(db, chunks.MIGRATE);

	for (const init of chunks.INIT) {
		db.exec(SqlRiteCore.template(init.sql, options.params, `INIT ${init.name}`));
	}

	for (const exec of chunks.EXEC) {
		execs.set(exec.name, { sql: exec.sql, bigint: Boolean(exec.bigint || readBigInts) });
	}

	for (const tx of chunks.TX) {
		txs.set(tx.name, { sql: tx.sql, bigint: Boolean(tx.bigint || readBigInts) });
	}

	for (const prep of chunks.PREP) {
		const stmt = db.prepare(prep.sql);
		if (prep.bigint) stmt.setReadBigInts(true);
		stmts.set(prep.name, stmt);
		prepBigints.set(prep.name, Boolean(prep.bigint || readBigInts));
	}

	port.postMessage({
		type: "READY",
		names: {
			EXEC: chunks.EXEC.map((e) => e.name),
			TX: chunks.TX.map((t) => t.name),
			PREP: chunks.PREP.map((p) => p.name),
		},
		prepParams: Object.fromEntries(
			chunks.PREP.map((p) => [p.name, SqlRiteCore.extractParams(p.sql)]),
		),
		preps: options.readers > 0 ? chunks.PREP : undefined,
	});
}

function getStmt(name) {
	let stmt = stmts.get(name);
	if (!stmt) {
		const prep = prepDefs.get(name);
		stmt = db.prepare(prep.sql);
		if (prep.bigint) stmt.setReadBigInts(true);
		stmts.set(name, stmt);
	}
	return stmt;
}

port.on("message", (msg) => {
	const { id, type, name, params } = msg;

	try {
		let result;
		if (type === "EXEC") {
			const exec = execs.get(name);
			result = SqlRiteCore.execMeta(
				/** @type {import("node:sqlite").StatementSync} */ (meta),
				exec.bigint,
				() => {
					db.exec(SqlRiteCore.template(exec.sql, params, `EXEC ${name}`));
				},
			);
		} else if (type === "TX") {
			const tx = txs.get(name);
			result = SqlRiteCore.execMeta(
				/** @type {import("node:sqlite").StatementSync} */ (meta),
				tx.bigint,
				() => {
					const sql = SqlRiteCore.template(tx.sql, params, `TX ${name}`);
					db.exec("BEGIN IMMEDIATE");
					try {
						db.exec(sql);
						db.exec("COMMIT");
					} catch (error) {
						if (db.isTransaction) db.exec("ROLLBACK");
						throw error;
					}
				},
			);
		} else if (type === "PREP_ALL") {
			result = getStmt(name).all(SqlRiteCore.jsonify(params));
		} else if (type === "PREP_GET") {
			result = getStmt(name).get(SqlRiteCore.jsonify(params));
		} else if (type === "PREP_RUN") {
			result = SqlRiteCore.runPrepared(
				stmts.get(name),
				SqlRiteCore.jsonify(params),
				/** @type {import("node:sqlite").StatementSync} */ (meta),
				prepBigints.get(name),
			);
		} else if (type === "CLOSE") {
			db.close();
			port.postMessage({ id, result: null });
			process.exit(0);
		}

		port.postMessage({ id, result });
	} catch (error) {
		if (
			readOnly &&
			(type === "PREP_ALL" || type === "PREP_GET") &&
			error instanceof Error &&
			"errcode" in error &&
			(Number(error.errcode) & 0xff) === 8
		) {
			stmts.delete(name);
			port.postMessage({ id, retry: true });
			return;
		}
		// postMessage structured-clones Errors: class, message, stack, and cause
		// survive the boundary; non-standard own props (e.g. errcode) do not.
		port.postMessage({ id, error });
	}
});
