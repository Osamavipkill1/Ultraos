import { createHash } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import express from "express";

const MAX_BODY = 64 * 1024 * 1024;
const sha = (text) => createHash("sha256").update(text).digest("hex");

function frame(meta, body) {
	const head = Buffer.from(JSON.stringify(meta));
	const size = Buffer.alloc(4);
	size.writeUInt32BE(head.length);
	return Buffer.concat(body ? [size, head, body] : [size, head]);
}

function unframe(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 4) throw new Error("frame");
	const length = buffer.readUInt32BE(0);
	if (4 + length > buffer.length) throw new Error("frame");
	return {
		meta: JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")),
		body: buffer.subarray(4 + length),
	};
}

const validText = (value, max = 8192) =>
	typeof value === "string" && value.length > 0 && value.length <= max;
const validIcon = (value) =>
	typeof value === "string" &&
	/^data:image\//.test(value) &&
	value.length <= 400_000;

function validResource(meta) {
	return (
		meta &&
		validText(meta.key, 16384) &&
		validText(meta.url, 16384) &&
		validText(meta.loose, 16384) &&
		validText(meta.siteId) &&
		(meta.method === "GET" || meta.method === "POST") &&
		Number.isInteger(meta.status) &&
		meta.status >= 100 &&
		meta.status <= 599 &&
		Array.isArray(meta.headers) &&
		meta.headers.every(
			(h) =>
				Array.isArray(h) &&
				h.length === 2 &&
				typeof h[0] === "string" &&
				typeof h[1] === "string"
		)
	);
}

export async function createSavedRouter(dir) {
	const sitesDir = join(dir, "sites");
	const resDir = join(dir, "res");
	const deletedFile = join(dir, "deleted.json");
	await mkdir(sitesDir, { recursive: true });
	await mkdir(resDir, { recursive: true });

	const sites = new Map();
	const resources = new Map();
	const byLoose = new Map();
	const bySite = new Map();
	let deleted = new Set();

	const siteFile = (id) => join(sitesDir, sha(id) + ".json");
	const metaFile = (key) => join(resDir, sha(key) + ".json");
	const binFile = (key) => join(resDir, sha(key) + ".bin");

	function add(map, name, key) {
		let set = map.get(name);
		if (!set) map.set(name, (set = new Set()));
		set.add(key);
	}

	function remove(map, name, key) {
		const set = map.get(name);
		if (!set) return;
		set.delete(key);
		if (!set.size) map.delete(name);
	}

	function index(meta) {
		resources.set(meta.key, meta);
		add(byLoose, meta.loose, meta.key);
		for (const id of meta.sites) add(bySite, id, meta.key);
	}

	function unindex(meta) {
		resources.delete(meta.key);
		remove(byLoose, meta.loose, meta.key);
		for (const id of meta.sites) remove(bySite, id, meta.key);
	}

	const chains = new Map();

	function serial(name, task) {
		const previous = chains.get(name) || Promise.resolve();
		const next = previous.catch(() => {}).then(task);
		chains.set(name, next);
		next
			.catch(() => {})
			.then(() => {
				if (chains.get(name) === next) chains.delete(name);
			});
		return next;
	}

	async function atomic(file, data) {
		const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
		await writeFile(tmp, data);
		await rename(tmp, file);
	}

	const saveSite = (site) =>
		serial("s:" + site.id, () =>
			atomic(siteFile(site.id), JSON.stringify(site))
		);
	const saveDeleted = () =>
		serial("deleted", () => atomic(deletedFile, JSON.stringify([...deleted])));

	async function load() {
		for (const name of await readdir(sitesDir)) {
			const file = join(sitesDir, name);
			if (name.endsWith(".tmp")) await rm(file, { force: true });
			if (!name.endsWith(".json")) continue;
			try {
				const site = JSON.parse(await readFile(file, "utf8"));
				if (validText(site.id)) sites.set(site.id, site);
			} catch (_) {}
		}
		for (const name of await readdir(resDir)) {
			const file = join(resDir, name);
			if (name.endsWith(".tmp")) await rm(file, { force: true });
			if (!name.endsWith(".json")) continue;
			try {
				const meta = JSON.parse(await readFile(file, "utf8"));
				if (validText(meta.key, 16384) && Array.isArray(meta.sites))
					index(meta);
			} catch (_) {}
		}
		try {
			deleted = new Set(JSON.parse(await readFile(deletedFile, "utf8")));
		} catch (_) {
			deleted = new Set();
		}

		for (const site of sites.values()) {
			const keys = bySite.get(site.id) || new Set();
			site.count = keys.size;
			site.size = 0;
			for (const key of keys) site.size += resources.get(key).size || 0;
		}
	}

	await load();

	function ensureSite(id) {
		let site = sites.get(id);
		if (!site) {
			const now = Date.now();
			site = {
				id,
				url: id,
				title: id,
				icon: null,
				savedAt: now,
				updatedAt: now,
				count: 0,
				size: 0,
			};
			sites.set(id, site);
			if (deleted.delete(id)) saveDeleted().catch(() => {});
		}
		return site;
	}

	function upsertSite(input, touch) {
		const known = sites.has(input.id);
		const site = ensureSite(input.id);
		const now = Date.now();
		if (!known) {
			if (validText(input.url)) site.url = input.url;
			site.title = validText(input.title, 1000) ? input.title : site.url;
			site.icon = validIcon(input.icon) ? input.icon : null;
			site.savedAt = Number(input.savedAt) || now;
			site.updatedAt = touch ? now : Number(input.updatedAt) || now;
			return site;
		}
		if (validIcon(input.icon) && !site.icon) site.icon = input.icon;
		if (
			validText(input.title, 1000) &&
			(!site.title || site.title === site.url)
		)
			site.title = input.title;
		site.updatedAt = touch
			? now
			: Math.max(site.updatedAt, Number(input.updatedAt) || 0);
		return site;
	}

	function updateSite(id, patch) {
		const site = sites.get(id);
		if (!site) return null;
		if (validText(patch.title, 1000)) site.title = patch.title;
		if (validIcon(patch.icon)) site.icon = patch.icon;
		site.updatedAt = Date.now();
		return site;
	}

	async function deleteSite(id) {
		const keys = [...(bySite.get(id) || [])];
		await Promise.all(
			keys.map((key) =>
				serial("r:" + key, async () => {
					const meta = resources.get(key);
					if (!meta || !meta.sites.includes(id)) return;
					const rest = meta.sites.filter((x) => x !== id);
					unindex(meta);
					if (rest.length) {
						const next = { ...meta, sites: rest };
						index(next);
						await atomic(metaFile(key), JSON.stringify(next));
					} else {
						await rm(metaFile(key), { force: true });
						await rm(binFile(key), { force: true });
					}
				})
			)
		);
		sites.delete(id);
		await serial("s:" + id, () => rm(siteFile(id), { force: true }));
		deleted.add(id);
		await saveDeleted();
	}

	function putResource(meta, body) {
		return serial("r:" + meta.key, async () => {
			const old = resources.get(meta.key);
			const members = new Set(old ? old.sites : []);
			const wasMember = members.has(meta.siteId);
			members.add(meta.siteId);
			const next = {
				key: meta.key,
				url: meta.url,
				method: meta.method,
				status: meta.status,
				statusText: typeof meta.statusText === "string" ? meta.statusText : "",
				headers: meta.headers,
				size: body ? body.length : 0,
				savedAt: Number(meta.savedAt) || Date.now(),
				loose: meta.loose,
				hasBody: Boolean(body),
				sites: [...members],
			};
			if (body) await atomic(binFile(meta.key), body);
			else await rm(binFile(meta.key), { force: true });
			await atomic(metaFile(meta.key), JSON.stringify(next));
			if (old) unindex(old);
			index(next);

			const delta = next.size - (old ? old.size : 0);
			const changed = new Set([meta.siteId]);
			if (delta)
				for (const id of old ? old.sites : []) {
					const other = sites.get(id);
					if (other) {
						other.size += delta;
						changed.add(id);
					}
				}
			const site = ensureSite(meta.siteId);
			if (!wasMember) {
				site.count += 1;
				site.size += next.size;
			}
			site.updatedAt = Date.now();
			await Promise.all([...changed].map((id) => saveSite(sites.get(id))));
			return { count: site.count, size: site.size };
		});
	}

	function linkResource(siteId, key) {
		return serial("r:" + key, async () => {
			const meta = resources.get(key);
			if (!meta) return false;
			if (meta.sites.includes(siteId)) return true;
			const next = { ...meta, sites: [...meta.sites, siteId] };
			await atomic(metaFile(key), JSON.stringify(next));
			unindex(meta);
			index(next);
			const site = ensureSite(siteId);
			site.count += 1;
			site.size += next.size;
			return true;
		});
	}

	function lookup(key, loose) {
		const exact = resources.get(key);
		if (exact || !loose) return exact || null;
		let best = null;
		for (const other of byLoose.get(loose) || []) {
			const meta = resources.get(other);
			if (meta && (!best || meta.savedAt > best.savedAt)) best = meta;
		}
		return best;
	}

	const router = express.Router();
	const json = express.json({ limit: "20mb" });
	const bad = (res, message = "bad request") =>
		res.status(400).json({ error: message });

	router.use((req, res, next) => {
		res.setHeader("Cache-Control", "no-store");
		next();
	});

	router.get("/sites", (req, res) => {
		res.json({ sites: [...sites.values()], deleted: [...deleted] });
	});

	router.get("/stats", (req, res) => {
		let size = 0;
		for (const meta of resources.values()) size += meta.size || 0;
		res.json({ count: sites.size, size });
	});

	router.post("/sites/get", json, (req, res) => {
		const { id } = req.body || {};
		const site = validText(id) ? sites.get(id) : null;
		if (!site) return res.status(404).json({ error: "not saved" });
		res.json(site);
	});

	router.post("/sites/upsert", json, async (req, res) => {
		const input = req.body || {};
		if (!validText(input.id)) return bad(res);
		const site = upsertSite(input, Boolean(input.touch));
		await saveSite(site);
		res.json(site);
	});

	router.post("/sites/update", json, async (req, res) => {
		const { id, patch } = req.body || {};
		if (!validText(id) || !patch || typeof patch !== "object") return bad(res);
		const site = updateSite(id, patch);
		if (!site) return res.status(404).json({ error: "not saved" });
		await saveSite(site);
		res.json(site);
	});

	router.post("/sites/delete", json, async (req, res) => {
		const { id } = req.body || {};
		if (!validText(id)) return bad(res);
		await deleteSite(id);
		res.json({ ok: true });
	});

	router.post("/resources/get", json, async (req, res) => {
		const { key, loose } = req.body || {};
		if (!validText(key, 16384)) return bad(res);
		const meta = lookup(key, validText(loose, 16384) ? loose : "");
		if (!meta) return res.status(404).json({ error: "not saved" });
		let body = null;
		try {
			if (meta.hasBody) body = await readFile(binFile(meta.key));
		} catch (_) {
			return res.status(404).json({ error: "not saved" });
		}
		res
			.type("application/octet-stream")
			.send(frame({ ...meta, sites: undefined }, body));
	});

	router.post(
		"/resources/put",
		express.raw({
			type: "application/octet-stream",
			limit: MAX_BODY + 4194304,
		}),
		async (req, res) => {
			let parsed;
			try {
				parsed = unframe(req.body);
			} catch (_) {
				return bad(res, "bad frame");
			}
			const { meta, body } = parsed;
			if (!validResource(meta) || body.length > MAX_BODY) return bad(res);
			res.json(await putResource(meta, meta.hasBody ? body : null));
		}
	);

	router.post("/resources/sync", json, async (req, res) => {
		const { siteId, keys } = req.body || {};
		if (!validText(siteId) || !Array.isArray(keys)) return bad(res);
		ensureSite(siteId);
		const missing = [];
		const toLink = [];
		for (const key of keys) {
			if (!validText(key, 16384)) continue;
			const meta = resources.get(key);
			if (!meta) missing.push(key);
			else if (!meta.sites.includes(siteId)) toLink.push(key);
		}
		const results = await Promise.all(
			toLink.map((key) => linkResource(siteId, key))
		);
		toLink.forEach((key, i) => {
			if (!results[i]) missing.push(key);
		});
		await saveSite(sites.get(siteId));
		res.json({ missing });
	});

	router.use((err, req, res, next) => {
		const status = err.status || err.statusCode || 500;
		if (status >= 500) console.error("saved sites:", err);
		res
			.status(status)
			.json({ error: status >= 500 ? "server error" : err.message });
	});

	return router;
}
