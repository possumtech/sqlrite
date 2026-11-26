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
const execs = new Map();
const txs = new Map();
const metas = new Map(); // name -> meta read (bigint or number) per the chunk's flag

if (readOnly) {
	// Readers receive parsed PREP chunks from the writer (no redundant disk scan)
	// and compile statements lazily on first .get()/.all() so write-only statements
	// are never prepared on read-only connections.
	for (const prep of preps) {
		prepDefs.set(prep.name, prep);
	}
	port.postMessage({ type: "READY" });
} else {
	const metaNum = SqlRiteCore.prepareMeta(db, false);
	const metaBig = SqlRiteCore.prepareMeta(db, true);
	const chunks = SqlRiteCore.loadChunks(options);

	SqlRiteCore.applyMigrations(db, chunks.MIGRATE);

	for (const init of chunks.INIT) {
		db.exec(SqlRiteCore.template(init.sql, options.params, `INIT ${init.name}`));
	}

	for (const exec of chunks.EXEC) {
		execs.set(exec.name, exec.sql);
		metas.set(exec.name, exec.bigint ? metaBig : metaNum);
	}

	for (const tx of chunks.TX) {
		txs.set(tx.name, tx.sql);
		metas.set(tx.name, tx.bigint ? metaBig : metaNum);
	}

	for (const prep of chunks.PREP) {
		const stmt = db.prepare(prep.sql);
		if (prep.bigint) stmt.setReadBigInts(true);
		stmts.set(prep.name, stmt);
		metas.set(prep.name, prep.bigint ? metaBig : metaNum);
	}

	port.postMessage({
		type: "READY",
		names: {
			EXEC: chunks.EXEC.map((e) => e.name),
			TX: chunks.TX.map((t) => t.name),
			PREP: chunks.PREP.map((p) => p.name),
		},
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
			db.exec(SqlRiteCore.template(execs.get(name), params, `EXEC ${name}`));
			result = SqlRiteCore.result(metas.get(name));
		} else if (type === "TX") {
			const sql = SqlRiteCore.template(txs.get(name), params, `TX ${name}`);
			db.exec("BEGIN IMMEDIATE");
			try {
				db.exec(sql);
				db.exec("COMMIT");
			} catch (error) {
				if (db.isTransaction) db.exec("ROLLBACK");
				throw error;
			}
			result = SqlRiteCore.result(metas.get(name));
		} else if (type === "PREP_ALL") {
			result = getStmt(name).all(SqlRiteCore.jsonify(params));
		} else if (type === "PREP_GET") {
			result = getStmt(name).get(SqlRiteCore.jsonify(params));
		} else if (type === "PREP_RUN") {
			stmts.get(name).run(SqlRiteCore.jsonify(params));
			result = SqlRiteCore.result(metas.get(name));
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
