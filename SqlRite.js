import { Worker } from "node:worker_threads";
import SqlRiteCore from "./SqlRiteCore.js";
import SqlRiteSync from "./SqlRiteSync.js";

const INTERNAL = Symbol("SqlRiteInternal");

export { SqlRiteSync };

export default class SqlRite {
	/** @type {import("node:worker_threads").Worker | undefined} */
	#writer;
	/** @type {SqlRiteSync | undefined} */
	#sync;
	/** @type {import("node:worker_threads").Worker[]} */
	#readers = [];
	#readerCount;
	#readerCursor = 0;
	/** @type {Set<string>} */
	#writerPinned = new Set();
	/** @type {Map<string, import("./SqlRiteCore.js").SqlParam[]>} */
	#prepParams = new Map();
	#id = 0;
	/** @type {Map<number, { type: string, name?: string, params?: unknown, resolve: (value: unknown) => void, reject: (reason?: unknown) => void }>} */
	#promises = new Map();
	/** @type {Map<import("node:worker_threads").Worker, number>} */
	#pending = new Map();
	/** @type {Array<() => void>} */
	#drainResolvers = [];
	/** @type {Promise<SqlRite>} */
	#readyPromise;
	/** @type {Promise<void> | undefined} */
	#closePromise;
	#closing = false;
	#shuttingDown = false;
	#closed = false;

	/**
	 * @param {import("./SqlRiteCore.js").SqlRiteOptions} [options]
	 * @param {symbol} [token]
	 */
	constructor(options = {}, token) {
		if (token !== INTERNAL) {
			throw new Error("SqlRite must be initialized using SqlRite.open(options)");
		}

		const defaults = {
			path: ":memory:",
			dir: "sql",
		};
		const merged = { ...defaults, ...options };
		if (merged.worker !== undefined && typeof merged.worker !== "boolean") {
			throw new Error("SqlRite: worker must be a boolean");
		}
		if (
			merged.readers !== undefined &&
			(!Number.isSafeInteger(merged.readers) || merged.readers < 0)
		) {
			throw new Error("SqlRite: readers must be a non-negative safe integer");
		}
		if (merged.worker === false && (merged.readers ?? 0) > 0) {
			throw new Error("SqlRite: readers cannot be used when worker is false");
		}
		if (merged.path === ":memory:" && (merged.readers ?? 0) > 0) {
			throw new Error("SqlRite: readers cannot be used with an in-memory database");
		}
		this.#readerCount = merged.readers ?? 0;

		if (merged.worker === false) {
			this.#readyPromise = this.#initializeSync(merged);
		} else {
			this.#writer = this.#createWorker(merged, false);
			this.#readyPromise = this.#initialize(merged);
		}
	}

	/**
	 * Opens a new SqlRite instance and waits for it to be fully initialized.
	 * @param {import("./SqlRiteCore.js").SqlRiteOptions} [options]
	 * @returns {Promise<SqlRite>}
	 */
	static async open(options) {
		const instance = new SqlRite(options, INTERNAL);
		await instance.ready();
		return instance;
	}

	ready() {
		return this.#readyPromise;
	}

	async #initialize(options) {
		try {
			const writer = /** @type {Worker} */ (this.#writer);
			const { names, prepParams, preps } = await this.#workerReady(writer);
			this.#readers = Array.from({ length: this.#readerCount }, () =>
				this.#createWorker(options, true, preps),
			);
			await Promise.all(this.#readers.map((reader) => this.#workerReady(reader)));
			this.#setupMethods(names, prepParams);
			return this;
		} catch (error) {
			this.#closed = true;
			await Promise.allSettled(this.#workers().map((worker) => worker.terminate()));
			throw error;
		}
	}

	async #initializeSync(options) {
		try {
			this.#sync = await SqlRiteSync.open(options);
			this.#setupSyncMethods(this.#sync);
			return this;
		} catch (error) {
			this.#closed = true;
			throw error;
		}
	}

	#workers() {
		return this.#writer ? [this.#writer, ...this.#readers] : [];
	}

	#createWorker(options, readOnly, preps) {
		const worker = new Worker(new URL("./SqlWorker.js", import.meta.url), {
			workerData: { options, readOnly, preps },
		});
		this.#pending.set(worker, 0);
		worker.on("message", (msg) => this.#handleMessage(worker, msg));
		worker.on("error", (error) => this.#fail(error));
		worker.on("exit", (code) => {
			if (!this.#closed && (!this.#shuttingDown || code !== 0)) {
				this.#fail(new Error(`Worker stopped with exit code ${code}`));
			}
		});
		return worker;
	}

	#workerReady(worker) {
		return new Promise((resolve, reject) => {
			const onMessage = (msg) => {
				if (msg.type !== "READY") return;
				cleanup();
				worker.unref();
				resolve({ names: msg.names, prepParams: msg.prepParams, preps: msg.preps });
			};
			const onError = (error) => {
				cleanup();
				reject(error);
			};
			const onExit = (code) => {
				cleanup();
				reject(new Error(`Worker stopped with exit code ${code}`));
			};
			const cleanup = () => {
				worker.off("message", onMessage);
				worker.off("error", onError);
				worker.off("exit", onExit);
			};
			worker.on("message", onMessage);
			worker.once("error", onError);
			worker.once("exit", onExit);
		});
	}

	#handleMessage(worker, msg) {
		if (msg.id === undefined) return;
		const promise = this.#promises.get(msg.id);
		if (!promise) return;
		this.#promises.delete(msg.id);
		this.#completeWorkerCall(worker);

		if (msg.retry === true) {
			this.#writerPinned.add(/** @type {string} */ (promise.name));
			this.#post(/** @type {Worker} */ (this.#writer), promise);
			return;
		}

		if (msg.error !== undefined) promise.reject(msg.error);
		else promise.resolve(msg.result);
		this.#resolveDrain();
	}

	#completeWorkerCall(worker) {
		const pending = (this.#pending.get(worker) ?? 1) - 1;
		this.#pending.set(worker, pending);
		if (pending === 0) worker.unref();
	}

	#rejectAll(err) {
		for (const promise of this.#promises.values()) {
			promise.reject(err);
		}
		this.#promises.clear();
		for (const worker of this.#pending.keys()) {
			this.#pending.set(worker, 0);
			worker.unref();
		}
		this.#resolveDrain();
	}

	#fail(error) {
		if (this.#closed) return;
		this.#closed = true;
		this.#rejectAll(error);
		for (const worker of this.#pending.keys()) worker.terminate();
	}

	#setupMethods(names, prepParams) {
		const writer = /** @type {Worker} */ (this.#writer);
		for (const name of names.EXEC) {
			this[name] = (params) => this.#callWorker(writer, "EXEC", name, params);
		}
		for (const name of names.TX) {
			this[name] = (params) => this.#callWorker(writer, "TX", name, params);
		}
		for (const name of names.PREP) {
			this.#prepParams.set(name, prepParams[name]);
			this[name] = {
				all: (params) => this.#callWorker(this.#selectReader(name), "PREP_ALL", name, params),
				get: (params) => this.#callWorker(this.#selectReader(name), "PREP_GET", name, params),
				run: (params) => this.#callWorker(writer, "PREP_RUN", name, params),
			};
		}
	}

	#setupSyncMethods(sync) {
		for (const [name, member] of Object.entries(sync)) {
			if (typeof member === "function") {
				this[name] = (params) => this.#callSync(() => member(params));
			} else {
				this[name] = {
					all: (params) => this.#callSync(() => member.all(params)),
					get: (params) => this.#callSync(() => member.get(params)),
					run: (params) => this.#callSync(() => member.run(params)),
				};
			}
		}
	}

	#selectReader(name) {
		if (this.#readers.length === 0 || this.#writerPinned.has(name)) {
			return /** @type {Worker} */ (this.#writer);
		}

		let selected = this.#readerCursor;
		let leastPending = Number.POSITIVE_INFINITY;
		for (let offset = 0; offset < this.#readers.length; offset++) {
			const index = (this.#readerCursor + offset) % this.#readers.length;
			const pending = this.#pending.get(this.#readers[index]) ?? 0;
			if (pending < leastPending) {
				selected = index;
				leastPending = pending;
			}
		}
		this.#readerCursor = (selected + 1) % this.#readers.length;
		return this.#readers[selected];
	}

	#send(worker, type, name, params) {
		const { promise, resolve, reject } = Promise.withResolvers();
		this.#post(worker, { type, name, params, resolve, reject });
		return promise;
	}

	#post(worker, call) {
		const id = this.#id++;
		worker.postMessage({ id, type: call.type, name: call.name, params: call.params });
		const pending = this.#pending.get(worker) ?? 0;
		if (pending === 0) worker.ref();
		this.#pending.set(worker, pending + 1);
		this.#promises.set(id, call);
	}

	async #callWorker(worker, type, name, params) {
		if (this.#closing || this.#closed) throw new Error("SqlRite instance is closed");
		await this.#readyPromise;
		const payload = type.startsWith("PREP_")
			? SqlRiteCore.bindParams(
					params,
					/** @type {import("./SqlRiteCore.js").SqlParam[]} */ (this.#prepParams.get(name)),
					`PREP ${name}`,
				)
			: params;
		return this.#send(worker, type, name, payload);
	}

	async #callSync(fn) {
		if (this.#closing || this.#closed) throw new Error("SqlRite instance is closed");
		await this.#readyPromise;
		return fn();
	}

	#drain() {
		if (this.#promises.size === 0) return Promise.resolve();
		return new Promise((resolve) => this.#drainResolvers.push(() => resolve(undefined)));
	}

	#resolveDrain() {
		if (this.#promises.size !== 0) return;
		for (const resolve of this.#drainResolvers) resolve();
		this.#drainResolvers = [];
	}

	close() {
		if (this.#closePromise) return this.#closePromise;
		this.#closing = true;
		this.#closePromise = this.#close();
		return this.#closePromise;
	}

	async #close() {
		await this.#readyPromise.catch(() => {});
		if (this.#sync) {
			if (this.#closed) return;
			this.#sync.close();
			this.#closed = true;
			return;
		}
		await this.#drain();
		if (this.#closed) return;
		this.#shuttingDown = true;
		await Promise.all(this.#workers().map((worker) => this.#send(worker, "CLOSE")));
		this.#closed = true;
	}

	async [Symbol.asyncDispose]() {
		await this.close();
	}
}
