import SqlRiteCore from "./SqlRiteCore.js";

export default class SqlRiteSync {
	/** @type {import("node:sqlite").DatabaseSync} */
	#db;
	/** @type {import("node:sqlite").StatementSync} */
	#meta;

	/**
	 * @param {import("node:sqlite").DatabaseSync} db
	 * @param {unknown} initializationError
	 */
	static #closeAfterFailure(db, initializationError) {
		try {
			db.close();
		} catch (cleanupError) {
			throw new AggregateError(
				[initializationError, cleanupError],
				"SqlRite: initialization failed and closing the database also failed",
				{ cause: initializationError },
			);
		}
	}

	/**
	 * @param {import("./SqlRiteCore.js").SqlRiteOptions} [options]
	 * @param {import("node:sqlite").DatabaseSync} [db] Connection whose ownership transfers to this instance.
	 */
	constructor(options = {}, db) {
		const merged = { path: ":memory:", dir: "sql", ...options };
		this.#db = db ?? SqlRiteCore.openDb(merged);
		try {
			if (!db) SqlRiteCore.initDb(this.#db, merged);
			this.#meta = SqlRiteCore.prepareMeta(this.#db);
			this.#setupChunks(merged);
		} catch (error) {
			SqlRiteSync.#closeAfterFailure(this.#db, error);
			throw error;
		}
	}

	/** @param {import("./SqlRiteCore.js").SqlRiteOptions} [options] */
	static async open(options = {}) {
		const merged = { path: ":memory:", dir: "sql", ...options };
		const db = SqlRiteCore.openDb(merged);
		try {
			SqlRiteCore.initDb(db, merged);
			await SqlRiteCore.registerFunctions(db, merged.functions);
		} catch (error) {
			SqlRiteSync.#closeAfterFailure(db, error);
			throw error;
		}
		// Ownership transfers here; the constructor closes the connection if SQL setup fails.
		return new SqlRiteSync(merged, db);
	}

	#setupChunks(merged) {
		const chunks = SqlRiteCore.loadChunks(merged);
		const readBigInts = Boolean(merged.readBigInts);

		SqlRiteCore.applyMigrations(this.#db, chunks.MIGRATE);

		for (const init of chunks.INIT) {
			this.#db.exec(SqlRiteCore.template(init.sql, merged.params, `INIT ${init.name}`));
		}

		for (const exec of chunks.EXEC) {
			const bigint = Boolean(exec.bigint || readBigInts);
			this[exec.name] = (params) =>
				SqlRiteCore.execMeta(this.#meta, bigint, () => {
					this.#db.exec(SqlRiteCore.template(exec.sql, params, `EXEC ${exec.name}`));
				});
		}

		for (const tx of chunks.TX) {
			const bigint = Boolean(tx.bigint || readBigInts);
			this[tx.name] = (params) =>
				SqlRiteCore.execMeta(this.#meta, bigint, () => {
					const sql = SqlRiteCore.template(tx.sql, params, `TX ${tx.name}`);
					this.#db.exec("BEGIN IMMEDIATE");
					try {
						this.#db.exec(sql);
						this.#db.exec("COMMIT");
					} catch (error) {
						if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
						throw error;
					}
				});
		}

		for (const prep of chunks.PREP) {
			const stmt = this.#db.prepare(prep.sql);
			if (prep.bigint) stmt.setReadBigInts(true);
			const bigint = Boolean(prep.bigint || readBigInts);
			const required = SqlRiteCore.extractParams(prep.sql);
			const context = `PREP ${prep.name}`;

			this[prep.name] = {
				all: (params) => stmt.all(SqlRiteCore.bindParams(params, required, context)),
				get: (params) => stmt.get(SqlRiteCore.bindParams(params, required, context)),
				run: (params) =>
					SqlRiteCore.runPrepared(
						stmt,
						SqlRiteCore.bindParams(params, required, context),
						this.#meta,
						bigint,
					),
			};
		}
	}

	close() {
		this.#db.close();
	}

	[Symbol.dispose]() {
		this.close();
	}
}
