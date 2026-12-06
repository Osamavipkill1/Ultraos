import { appendFileSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

export const AD_NOISE =
	/doubleclick|googleads|googlesyndication|googleadservices|google-analytics|googletagmanager|google\.com\/(ccm|pagead|rmkt)|bat\.bing|adsystem|adnxs|criteo|taboola|outbrain|facebook\.net|scorecardresearch|hotjar|clarity\.ms|nobleflash|merequartz|timeprince|getadmiral|adsafeprotected|adsrvr|optable/i;

export function eventProblem(e) {
	return (
		/^(error|rejection|console\.error)$/.test(e.kind) ||
		(e.kind === "resource" && !AD_NOISE.test(e.msg)) ||
		/still loading|not proxied|not reachable/.test(e.msg)
	);
}

const REQUEST_FIELDS = {
	n: "number",
	t: "number",
	method: "string",
	url: "string",
	from: "string",
	leak: "boolean",
	kind: "string",
	mode: "string",
	state: "string",
	status: "number",
	ms: "number",
	error: "string",
	bytes: "number",
	body: "string",
	bodyError: "string",
	lastByte: "number",
	type: "string",
	peek: "string",
	problem: "string",
};

function cleanRequest(raw) {
	const out = {};
	for (const [field, type] of Object.entries(REQUEST_FIELDS)) {
		const value = raw[field];
		if (typeof value !== type) continue;
		if (type === "number" && !Number.isFinite(value)) continue;
		out[field] = type === "string" ? value.slice(0, 2000) : value;
	}
	if (Array.isArray(raw.probe))
		out.probe = raw.probe.slice(0, 40).map((x) => String(x).slice(0, 600));
	return out;
}

const PENDING_LOST_AFTER = 90_000;

export function createLogs(config) {
	const { debug } = config;
	const requests = new Map();
	const events = [];
	const bypass = { count: 0, recent: [] };
	const recent = new Map();
	let lines = [];
	let timer = null;
	let ready = null;
	let failed = false;
	let version = 1;
	let fileSize = null;

	function write(text) {
		if (!debug.enabled) return;
		lines.push(text.replace(/\n/g, "\n    "));
		if (!timer) timer = setTimeout(flush, 500);
	}

	async function flush() {
		timer = null;
		if (!lines.length) return;
		const chunk = lines.join("\n") + "\n";
		lines = [];
		try {
			ready ??= mkdir(dirname(debug.logFile), { recursive: true });
			await ready;
			fileSize ??= await stat(debug.logFile).then(
				(s) => s.size,
				() => 0
			);
			if (fileSize > debug.maxLogFileMB * 1024 * 1024) {
				await rename(debug.logFile, debug.logFile + ".old");
				fileSize = 0;
			}
			await appendFile(debug.logFile, chunk);
			fileSize += Buffer.byteLength(chunk);
		} catch (err) {
			if (!failed)
				console.warn(`could not write ${debug.logFile}: ${err.message}`);
			failed = true;
		}
	}

	function flushNow() {
		if (!lines.length) return;
		try {
			appendFileSync(debug.logFile, lines.join("\n") + "\n");
		} catch {}
		lines = [];
	}

	const stamp = () => new Date().toISOString();

	function addRequests(client, boot, list, sentAt) {
		if (!debug.enabled || !Array.isArray(list)) return;
		version++;
		const offset = Number.isFinite(sentAt) ? Date.now() - sentAt : 0;
		for (const raw of list.slice(0, 500)) {
			if (!raw || typeof raw !== "object") continue;
			const fields = cleanRequest(raw);
			if (typeof fields.n !== "number" || !fields.url) continue;
			if (fields.t) fields.t += offset;
			if (fields.lastByte) fields.lastByte += offset;
			const key = `${client}|${String(boot).slice(0, 12)}|${fields.n}`;
			const entry = Object.assign(requests.get(key) || { client }, fields);
			if (Array.isArray(raw.probe)) entry.probe = fields.probe;
			entry.updated = Date.now();
			requests.delete(key);
			requests.set(key, entry);
			if (
				entry.problem &&
				entry.problem !== entry.logged &&
				!AD_NOISE.test(entry.url)
			) {
				entry.logged = entry.problem;
				write(
					`${stamp()}  request  [${client}]  ${entry.problem}  ${entry.kind} ${entry.method} ${entry.url}`
				);
			} else if (
				debug.logEverything &&
				entry.state !== "pending" &&
				!entry.logged
			) {
				entry.logged = "all";
				write(
					`${stamp()}  request  [${client}]  ${entry.status}  ${entry.kind} ${entry.method} ${entry.url}`
				);
			}
		}
		while (requests.size > debug.maxRequests)
			requests.delete(requests.keys().next().value);
	}

	function addEvents(client, list) {
		if (!debug.enabled || !Array.isArray(list)) return;
		version++;
		const now = Date.now();
		for (const raw of list.slice(0, 100)) {
			if (!raw || typeof raw !== "object") continue;
			const event = {
				t: now,
				client,
				kind: String(raw.kind || "").slice(0, 24),
				page: String(raw.page || "").slice(0, 300),
				msg: String(raw.msg || "").slice(0, 700),
			};
			events.push(event);
			if (debug.logEverything || eventProblem(event)) {
				const same = `${client}|${event.kind}|${event.page}|${event.msg}`;
				if (now - (recent.get(same) || 0) > 2000)
					write(
						`${stamp()}  page     [${client}]  ${event.kind}  ${event.page}  ${event.msg}`
					);
				recent.set(same, now);
			}
		}
		while (events.length > debug.maxEvents) events.shift();
		if (recent.size > 500) recent.clear();
	}

	function addBypass(client, entry) {
		version++;
		bypass.count++;
		bypass.recent.unshift(entry);
		bypass.recent.length = Math.min(bypass.recent.length, 60);
		write(
			`${stamp()}  server   [${client}]  request reached the server without the service worker  ${entry.method} ${entry.url} (dest=${entry.dest || "?"} site=${entry.site || "?"})`
		);
	}

	function snapshot(limit = 500) {
		const now = Date.now();
		const log = [...requests.values()]
			.slice(-limit)
			.reverse()
			.map((e) =>
				e.state === "pending" && now - e.updated > PENDING_LOST_AFTER
					? { ...e, state: "lost", problem: "" }
					: e
			);
		return {
			version,
			now,
			log,
			events: events.slice(-limit).reverse(),
			bypass,
		};
	}

	function clear() {
		version++;
		requests.clear();
		events.length = 0;
		bypass.count = 0;
		bypass.recent.length = 0;
	}

	return {
		addRequests,
		addEvents,
		addBypass,
		snapshot,
		clear,
		flushNow,
		version: () => version,
	};
}
