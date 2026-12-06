"use strict";

(function (global) {
	const DB_NAME = "uv-saved-sites";
	const DB_VERSION = 1;
	let dbPromise = null;

	function openDB() {
		if (dbPromise) return dbPromise;
		dbPromise = new Promise((resolve, reject) => {
			const open = indexedDB.open(DB_NAME, DB_VERSION);
			open.onupgradeneeded = () => {
				const db = open.result;
				if (!db.objectStoreNames.contains("sites"))
					db.createObjectStore("sites", { keyPath: "id" });
				if (!db.objectStoreNames.contains("resources")) {
					const resources = db.createObjectStore("resources", {
						keyPath: "key",
					});
					resources.createIndex("sites", "sites", { multiEntry: true });
					resources.createIndex("loose", "loose");
				}
				if (!db.objectStoreNames.contains("bodies"))
					db.createObjectStore("bodies", { keyPath: "key" });
				if (!db.objectStoreNames.contains("meta"))
					db.createObjectStore("meta", { keyPath: "k" });
			};
			open.onsuccess = () => {
				const db = open.result;
				db.onversionchange = () => {
					db.close();
					dbPromise = null;
				};
				resolve(db);
			};
			open.onerror = () => {
				dbPromise = null;
				reject(open.error);
			};
		});
		return dbPromise;
	}

	function req(request) {
		return new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	async function tx(names, mode, fn) {
		const db = await openDB();
		return new Promise((resolve, reject) => {
			const t = db.transaction(names, mode);
			const stores = {};
			for (const name of names) stores[name] = t.objectStore(name);
			let out;
			t.oncomplete = () => resolve(out);
			t.onabort = () =>
				reject(
					t.error || new DOMException("Transaction aborted", "AbortError")
				);
			fn(stores).then(
				(value) => {
					out = value;
				},
				(err) => {
					reject(err);
					try {
						t.abort();
					} catch (_) {}
				}
			);
		});
	}

	const ALL = ["sites", "resources", "bodies"];

	const local = {
		beginSite({ id, url, title, icon }) {
			return tx(["sites"], "readwrite", async (s) => {
				const old = await req(s.sites.get(id));
				const now = Date.now();
				const site = old || {
					id,
					url,
					title: title || url,
					icon: icon || null,
					savedAt: now,
					updatedAt: now,
					count: 0,
					size: 0,
				};
				site.updatedAt = now;
				s.sites.put(site);
				return site;
			});
		},

		updateSite(id, patch) {
			return tx(["sites"], "readwrite", async (s) => {
				const site = await req(s.sites.get(id));
				if (!site) return null;
				for (const [k, v] of Object.entries(patch)) if (v) site[k] = v;
				s.sites.put(site);
				return site;
			});
		},

		getSite(id) {
			return tx(["sites"], "readonly", (s) => req(s.sites.get(id)));
		},

		async listSites() {
			const sites = await tx(["sites"], "readonly", (s) =>
				req(s.sites.getAll())
			);
			return sites.sort((a, b) => b.updatedAt - a.updatedAt);
		},

		putResource(meta, body, siteId) {
			return tx(ALL, "readwrite", async (s) => {
				const old = await req(s.resources.get(meta.key));
				const sites = new Set(old ? old.sites : []);
				const wasMember = sites.has(siteId);
				sites.add(siteId);
				s.resources.put({ ...meta, sites: [...sites] });
				if (body) s.bodies.put({ key: meta.key, body });
				else s.bodies.delete(meta.key);
				const site = await req(s.sites.get(siteId));
				if (!site) return null;
				site.size += meta.size - (wasMember && old ? old.size : 0);
				if (!wasMember) site.count += 1;
				site.updatedAt = Date.now();
				s.sites.put(site);
				return { count: site.count, size: site.size };
			});
		},

		getResource(key) {
			return tx(["resources", "bodies"], "readonly", async (s) => {
				const meta = await req(s.resources.get(key));
				if (!meta) return null;
				const row = await req(s.bodies.get(key));
				return { meta, body: row ? row.body : null };
			});
		},

		findLoose(loose) {
			return tx(["resources", "bodies"], "readonly", async (s) => {
				const all = await req(
					s.resources.index("loose").getAll(IDBKeyRange.only(loose))
				);
				if (!all.length) return null;
				all.sort((a, b) => b.savedAt - a.savedAt);
				const row = await req(s.bodies.get(all[0].key));
				return { meta: all[0], body: row ? row.body : null };
			});
		},

		deleteSite(id) {
			return tx(ALL, "readwrite", async (s) => {
				await new Promise((resolve, reject) => {
					const cursor = s.resources
						.index("sites")
						.openCursor(IDBKeyRange.only(id));
					cursor.onsuccess = () => {
						const c = cursor.result;
						if (!c) return resolve();
						const rec = c.value;
						const rest = rec.sites.filter((x) => x !== id);
						if (rest.length) c.update({ ...rec, sites: rest });
						else {
							c.delete();
							s.bodies.delete(rec.key);
						}
						c.continue();
					};
					cursor.onerror = () => reject(cursor.error);
				});
				s.sites.delete(id);
			});
		},

		totalSize() {
			return tx(["resources"], "readonly", (s) => {
				return new Promise((resolve, reject) => {
					let total = 0;
					const cursor = s.resources.openCursor();
					cursor.onsuccess = () => {
						const c = cursor.result;
						if (!c) return resolve(total);
						total += c.value.size || 0;
						c.continue();
					};
					cursor.onerror = () => reject(cursor.error);
				});
			});
		},

		markSynced(id, flag) {
			return tx(["sites"], "readwrite", async (s) => {
				const site = await req(s.sites.get(id));
				if (!site || site.synced === flag) return;
				site.synced = flag;
				s.sites.put(site);
			});
		},

		siteResources(id) {
			return tx(["resources"], "readonly", (s) =>
				req(s.resources.index("sites").getAll(IDBKeyRange.only(id)))
			);
		},

		getBody(key) {
			return tx(["bodies"], "readonly", async (s) => {
				const row = await req(s.bodies.get(key));
				return row ? row.body : null;
			});
		},

		getMeta(k) {
			return tx(["meta"], "readonly", async (s) => {
				const row = await req(s.meta.get(k));
				return row ? row.v : null;
			});
		},

		setMeta(k, v) {
			return tx(["meta"], "readwrite", async (s) => {
				s.meta.put({ k, v });
			});
		},
	};

	const API = "/api/saved";
	let downUntil = 0;

	async function remote(path, { json, body, timeout = 6000 } = {}) {
		if (Date.now() < downUntil) throw new Error("Shared store unreachable");
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeout);
		let res;
		try {
			res = await fetch(API + path, {
				method: json || body ? "POST" : "GET",
				cache: "no-store",
				signal: controller.signal,
				headers: json
					? { "content-type": "application/json" }
					: body
						? { "content-type": "application/octet-stream" }
						: undefined,
				body: json ? JSON.stringify(json) : body,
			});
		} catch (err) {
			downUntil = Date.now() + 4000;
			throw err;
		} finally {
			clearTimeout(timer);
		}
		if (!res.ok && res.status !== 404)
			throw new Error("Shared store error " + res.status);
		return res;
	}

	let active = 0;
	const waiting = [];

	function limited(task) {
		return new Promise((resolve, reject) => {
			const run = () => {
				active++;
				task()
					.then(resolve, reject)
					.then(() => {
						active--;
						const next = waiting.shift();
						if (next) next();
					});
			};
			if (active < 3) run();
			else waiting.push(run);
		});
	}

	function pack(meta, body) {
		const head = new TextEncoder().encode(JSON.stringify(meta));
		const data = body ? new Uint8Array(body) : null;
		const out = new Uint8Array(4 + head.length + (data ? data.length : 0));
		new DataView(out.buffer).setUint32(0, head.length);
		out.set(head, 4);
		if (data) out.set(data, 4 + head.length);
		return out;
	}

	async function unpack(res) {
		const buffer = await res.arrayBuffer();
		const length = new DataView(buffer).getUint32(0);
		const meta = JSON.parse(
			new TextDecoder().decode(new Uint8Array(buffer, 4, length))
		);
		return { meta, body: meta.hasBody ? buffer.slice(4 + length) : null };
	}

	const pushing = new Map();

	async function pushSite(site) {
		await remote("/sites/upsert", {
			json: {
				id: site.id,
				url: site.url,
				title: site.title,
				icon: site.icon,
				savedAt: site.savedAt,
				updatedAt: site.updatedAt,
			},
		});
		const metas = await local.siteResources(site.id);
		const missing = new Set();
		for (let i = 0; i < metas.length; i += 2000) {
			const keys = metas.slice(i, i + 2000).map((m) => m.key);
			const answer = await remote("/resources/sync", {
				json: { siteId: site.id, keys },
				timeout: 30000,
			}).then((r) => r.json());
			for (const key of answer.missing) missing.add(key);
		}
		await Promise.all(
			metas
				.filter((m) => missing.has(m.key))
				.map((m) =>
					limited(async () => {
						const body = await local.getBody(m.key);
						const { sites, ...meta } = m;
						await remote("/resources/put", {
							body: pack(
								{ ...meta, siteId: site.id, hasBody: body != null },
								body
							),
							timeout: 120000,
						});
					})
				)
		);
		await local.markSynced(site.id, true);
	}

	function push(site) {
		if (!pushing.has(site.id))
			pushing.set(
				site.id,
				pushSite(site)
					.catch(() => {})
					.then(() => pushing.delete(site.id))
			);
		return pushing.get(site.id);
	}

	const UVStore = {
		async beginSite(info) {
			let site = null;
			let failure = null;
			try {
				site = await local.beginSite(info);
			} catch (err) {
				failure = err;
			}
			try {
				const shared = await remote("/sites/upsert", {
					json: { ...info, touch: true },
				}).then((r) => r.json());
				if (!site) site = shared;
			} catch (err) {
				failure = failure || err;
			}
			if (!site) throw failure;
			return site;
		},

		async updateSite(id, patch) {
			let site = null;
			try {
				site = await local.updateSite(id, patch);
			} catch (_) {}
			try {
				const res = await remote("/sites/update", { json: { id, patch } });
				if (res.ok && !site) site = await res.json();
			} catch (_) {
				local.markSynced(id, false).catch(() => {});
			}
			return site;
		},

		async getSite(id) {
			try {
				const site = await local.getSite(id);
				if (site) return site;
			} catch (_) {}
			try {
				const res = await remote("/sites/get", { json: { id } });
				if (res.ok) return await res.json();
			} catch (_) {}
			return null;
		},

		async listSites() {
			let mine = [];
			try {
				mine = await local.listSites();
			} catch (_) {}
			let state;
			try {
				state = await remote("/sites").then((r) => r.json());
				if (!state || !Array.isArray(state.sites)) throw new Error("bad list");
			} catch (_) {
				return mine;
			}
			const shared = new Map(state.sites.map((s) => [s.id, s]));
			const removed = new Set(state.deleted || []);
			for (const site of mine) {
				const there = shared.get(site.id);
				if (!there && removed.has(site.id)) {
					local.deleteSite(site.id).catch(() => {});
					continue;
				}
				if (!there || site.synced !== true) push(site);
				if (!there) shared.set(site.id, site);
			}
			return [...shared.values()].sort((a, b) => b.updatedAt - a.updatedAt);
		},

		async putResource(meta, body, siteId) {
			let stats = null;
			let failure = null;
			try {
				stats = await local.putResource(meta, body, siteId);
			} catch (err) {
				failure = err;
			}
			try {
				const res = await limited(() =>
					remote("/resources/put", {
						body: pack({ ...meta, siteId, hasBody: body != null }, body),
						timeout: 120000,
					})
				);
				const shared = await res.json();
				return { count: shared.count, size: shared.size };
			} catch (err) {
				local.markSynced(siteId, false).catch(() => {});
				if (failure) throw failure;
				return stats;
			}
		},

		async find(key, loose) {
			try {
				const res = await remote("/resources/get", {
					json: { key, loose: loose || "" },
					timeout: 15000,
				});
				if (res.ok) return await unpack(res);
			} catch (_) {}
			try {
				const hit = await local.getResource(key);
				if (hit) return hit;
				if (loose) return await local.findLoose(loose);
			} catch (_) {}
			return null;
		},

		getResource: (key) => UVStore.find(key, ""),
		findLoose: (loose) => local.findLoose(loose),

		async deleteSite(id) {
			await remote("/sites/delete", { json: { id } });
			await local.deleteSite(id).catch(() => {});
		},

		async totalSize() {
			try {
				return (await remote("/stats").then((r) => r.json())).size;
			} catch (_) {
				return local.totalSize();
			}
		},

		getMeta: (k) => local.getMeta(k),
		setMeta: (k, v) => local.setMeta(k, v),
	};

	global.UVStore = UVStore;
})(self);
