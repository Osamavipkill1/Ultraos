"use strict";

importScripts("/uv/uv.bundle.js");
importScripts("/uv/uv.config.js");
importScripts(__uv$config.sw || "/uv/uv.sw.js");
importScripts("/offline-store.js");

importScripts("/config.js");

const CFG = self.ULTRAOS;
const SAVED_SITES = !!CFG.savedSites;
const BLOCK_ADS = !!CFG.adBlocker;
const REROUTE_LEAKS = !!CFG.rerouteLeaks;
const DEBUG = !!(CFG.debug && CFG.debug.enabled);
const LOG_MAX = (CFG.debug && CFG.debug.maxRequests) || 2000;
const HTTP_CACHE = !SAVED_SITES && !!(CFG.httpCache && CFG.httpCache.enabled);
const HTTP_CACHE_MAX =
	((CFG.httpCache && CFG.httpCache.maxMB) || 200) * 1048576;
const HTTP_CACHE_ENTRY_MAX =
	((CFG.httpCache && CFG.httpCache.maxEntryMB) || 60) * 1048576;
const HTTP_CACHE_NAME = "uv-http-1";
const WARM_CONNECTIONS = CFG.warmConnections !== false;

const MAX_BODY = 64 * 1024 * 1024;
const NO_BODY = new Set([101, 204, 205, 304]);
const MARK = "x-uv-save-ctx";
const ORIGIN_PREFIX = self.location.origin + __uv$config.prefix;

const uv = new UVServiceWorker();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

self.addEventListener("install", (event) => {
	event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			for (const name of await caches.keys())
				if (!HTTP_CACHE || name !== HTTP_CACHE_NAME) await caches.delete(name);
			await self.clients.claim();
		})()
	);
});

const inflight = new Map();
const ctxByRequest = new WeakMap();
let nextId = 1;

function takeCtx(init) {
	const headers = init && init.headers;
	if (!headers || typeof headers !== "object" || !(MARK in headers))
		return null;
	const id = headers[MARK];
	delete headers[MARK];
	return inflight.get(id) || null;
}

const HEADERS_TIMEOUT = 35000;
const RESET_COOLDOWN = 20000;
const BODY_IDLE_MS = 30000;
const WATCH_MIN_BYTES = 131072;

class StuckError extends Error {}

function withWatchdog(start, init) {
	const accept = String((init && init.headers && init.headers.accept) || "");
	if (/text\/event-stream/i.test(accept)) return start();
	return new Promise((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			settled = true;
			reject(new StuckError("no response from the server"));
		}, HEADERS_TIMEOUT);
		start().then(
			(res) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(res);
			},
			(err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(err);
			}
		);
	});
}

let resetting = null;
let lastReset = 0;

function resetTransport() {
	if (resetting) return resetting;
	if (Date.now() - lastReset < RESET_COOLDOWN) return Promise.resolve(false);
	lastReset = Date.now();
	resetting = (async () => {
		const pages = await self.clients.matchAll({
			type: "window",
			includeUncontrolled: true,
		});
		if (!pages.length) return false;
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve(false), 5000);
			for (const page of pages) {
				const channel = new MessageChannel();
				channel.port1.onmessage = () => {
					clearTimeout(timer);
					resolve(true);
				};
				try {
					page.postMessage({ type: "uv-reset-transport" }, [channel.port2]);
				} catch (_) {}
			}
		});
	})().finally(() => {
		resetting = null;
	});
	return resetting;
}

function setsCookie(response) {
	try {
		const headers = response.rawHeaders || response.headers;
		if (!headers) return false;
		if (typeof headers.has === "function")
			return headers.has("set-cookie") || headers.has("Set-Cookie");
		return Object.keys(headers).some((k) => k.toLowerCase() === "set-cookie");
	} catch (_) {
		return false;
	}
}

const bareFetch = uv.bareClient.fetch.bind(uv.bareClient);
uv.bareClient.fetch = async (url, init) => {
	const ctx = takeCtx(init);
	const method = String((init && init.method) || "GET").toUpperCase();
	const safeToRepeat =
		(method === "GET" || method === "HEAD") && !(init && init.body);
	let retried = false;
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await withWatchdog(() => bareFetch(url, init), init);
			if (ctx && setsCookie(response)) ctx.noStore = true;
			return response;
		} catch (err) {
			if (err instanceof StuckError) {
				await resetTransport();
				if (!retried && safeToRepeat) {
					retried = true;
					continue;
				}
				if (ctx) ctx.error = err;
				throw err;
			}

			const message = String((err && err.message) || err);
			if (attempt < 40 && /wasm not loaded yet|^not ready$/i.test(message)) {
				await sleep(250);
				continue;
			}
			if (ctx) ctx.error = err;
			throw err;
		}
	}
};

uv.on("request", (event) => {
	const ctx = ctxByRequest.get(event.data.request);
	if (ctx) event.data.headers[MARK] = ctx.id;
});

uv.on("response", (event) => {
	const res = event.data;
	const ctx = ctxByRequest.get(res.request.request);
	if (ctx && ctx.session) capture(ctx, res);

	if (
		DEBUG &&
		PEEK_HOSTS &&
		ctx &&
		ctx.entry &&
		typeof res.body === "string" &&
		PEEK_HOSTS.test(hostOf(ctx.target))
	)
		probe(ctx.entry, res.body);
	try {
		injectTracer(res, ctx && ctx.target);
	} catch (_) {}
});

const sessions = new Map();
let sessionsLoaded = false;

async function loadSessions() {
	if (sessionsLoaded) return;
	sessionsLoaded = true;
	try {
		for (const s of (await UVStore.getMeta("sessions")) || [])
			if (!sessions.has(s.id))
				sessions.set(s.id, {
					...s,
					hosts: new Set(s.hosts),
					checked: 0,
					last: 0,
					stats: null,
				});
	} catch (_) {}
}

function persistSessions() {
	const rows = [...sessions.values()].map((s) => ({
		id: s.id,
		mode: s.mode,
		siteId: s.siteId,
		page: s.page,
		t: s.t,
		hosts: [...s.hosts],
	}));
	UVStore.setMeta("sessions", rows).catch(() => {});
}

async function liveSessions() {
	await loadSessions();
	const now = Date.now();
	const out = [];
	for (const s of [...sessions.values()]) {
		if (now - s.checked > 3000) {
			const client = await self.clients.get(s.id).catch(() => null);
			if (!client) {
				sessions.delete(s.id);
				persistSessions();
				continue;
			}
			s.checked = now;
		}
		out.push(s);
	}
	return out;
}

function hostOf(url) {
	try {
		return new URL(url).host;
	} catch (_) {
		return "";
	}
}

async function pickSession(req, target) {
	const list = await liveSessions();
	if (!list.length) return null;
	if (list.length === 1) return list[0];

	const from = req.referrer && decodeTarget(req.referrer);
	const host = hostOf(from || target);
	return (
		list.filter((s) => s.hosts.has(host)).sort((a, b) => b.t - a.t)[0] || null
	);
}

self.addEventListener("message", (event) => {
	const data = event.data;
	if (!data || typeof data !== "object") return;
	const id = event.source && event.source.id;
	const port = event.ports && event.ports[0];
	const reply = (value) => {
		try {
			if (port) port.postMessage(value);
		} catch (_) {}
	};
	if (data.type === "uv-session" && id) {
		event.waitUntil(
			(async () => {
				await loadSessions();
				const prev = sessions.get(id);
				const hosts = new Set(prev ? prev.hosts : []);
				const host = hostOf(data.page);
				if (host) hosts.add(host);
				const keep =
					prev && prev.mode === data.mode && prev.siteId === data.siteId;
				sessions.set(id, {
					id,
					mode: data.mode,
					siteId: data.siteId || null,
					page: data.page || "",
					t: Date.now(),
					hosts,
					checked: Date.now(),
					last: 0,
					stats: null,
					full: keep ? prev.full : false,
				});
				persistSessions();
				reply({ ok: true });
			})().catch(() => reply({ ok: false }))
		);
	} else if (data.type === "uv-session-end" && id) {
		event.waitUntil(
			loadSessions().then(() => {
				sessions.delete(id);
				persistSessions();
			})
		);
	}
});

async function notify(session, message) {
	const client = await self.clients.get(session.id).catch(() => null);
	if (client) client.postMessage(message);
}

function progress(session, stats) {
	if (!stats) return;
	session.stats = stats;
	const now = Date.now();
	const send = () => {
		session.last = Date.now();
		session.timer = 0;
		notify(session, { type: "uv-progress", ...session.stats });
	};
	if (now - session.last >= 300) send();
	else if (!session.timer) session.timer = setTimeout(send, 300);
}

function storeFailed(session, err) {
	if (session.full) return;
	session.full = true;
	const quota = err && err.name === "QuotaExceededError";
	notify(session, { type: "uv-error", code: quota ? "quota" : "storage" });
}

function decodeTarget(href) {
	if (!href.startsWith(ORIGIN_PREFIX)) return null;
	let rest = href.slice(ORIGIN_PREFIX.length);
	const hash = rest.indexOf("#");
	if (hash !== -1) rest = rest.slice(0, hash);
	try {
		const url = new URL(__uv$config.decodeUrl(rest));
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		url.hash = "";
		return url.href;
	} catch (_) {
		return null;
	}
}

function looseKey(method, target) {
	const url = new URL(target);
	return method + " " + url.origin + url.pathname;
}

async function digest(buffer) {
	if (self.crypto && self.crypto.subtle) {
		const hash = new Uint8Array(
			await self.crypto.subtle.digest("SHA-256", buffer)
		);
		return Array.from(hash.slice(0, 12), (b) =>
			b.toString(16).padStart(2, "0")
		).join("");
	}
	let x = 2166136261;
	for (const b of new Uint8Array(buffer)) {
		x ^= b;
		x = Math.imul(x, 16777619);
	}
	return (x >>> 0).toString(16);
}

async function bodyTag(req) {
	if (req.method === "GET" || req.method === "HEAD") return "";
	try {
		const buffer = await req.clone().arrayBuffer();
		return buffer.byteLength ? " #" + (await digest(buffer)) : "";
	} catch (_) {
		return "";
	}
}

function flattenHeaders(headers) {
	return Object.entries(headers || {}).map(([k, v]) => [
		k.toLowerCase(),
		String(v),
	]);
}

async function drain(stream) {
	const reader = stream.getReader();
	const chunks = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_BODY) {
			reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out.buffer;
}

function capture(ctx, res) {
	const method = ctx.req.method;
	let status = res.status;
	if (method !== "GET" && method !== "POST") return;
	if (status < 200 || status > 599 || status === 304) return;
	const headers = flattenHeaders(res.headers);
	const header = (name) => (headers.find(([k]) => k === name) || [])[1] || "";
	if (/text\/event-stream/i.test(header("content-type"))) return;
	if (Number(header("content-length")) > MAX_BODY) return;

	if (status === 206) {
		const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header("content-range"));
		if (!m || m[1] !== "0" || Number(m[2]) + 1 !== Number(m[3])) return;
		status = 200;
		for (let i = headers.length - 1; i >= 0; i--)
			if (headers[i][0] === "content-range") headers.splice(i, 1);
	}

	const body = res.body;
	let bytes;
	if (body == null) bytes = Promise.resolve(null);
	else if (typeof body === "string")
		bytes = Promise.resolve(new TextEncoder().encode(body).buffer);
	else if (body instanceof ReadableStream) {
		const [keep, copy] = body.tee();
		res.body = keep;
		bytes = drain(copy);
	} else if (body instanceof ArrayBuffer)
		bytes = Promise.resolve(body.slice(0));
	else if (ArrayBuffer.isView(body))
		bytes = Promise.resolve(
			body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
		);
	else if (body instanceof Blob) bytes = body.arrayBuffer();
	else return;

	const session = ctx.session;
	ctx.pending.push(
		bytes
			.then(async (buffer) => {
				if (buffer === undefined || session.full) return;
				const meta = {
					key: ctx.key,
					url: ctx.target,
					method,
					status,
					statusText: res.statusText || "",
					headers,
					size: buffer ? buffer.byteLength : 0,
					savedAt: Date.now(),
					loose: ctx.loose,
				};
				progress(
					session,
					await UVStore.putResource(meta, buffer, session.siteId)
				);
			})
			.catch((err) => storeFailed(session, err))
	);
}

function isolated(headers) {
	if (self.crossOriginIsolated)
		headers.set("Cross-Origin-Embedder-Policy", "require-corp");
	return headers;
}

const SAVED_ORIGIN = new RegExp(
	"https?://[^/\"'\\s\\\\<>()]+(?=" +
		__uv$config.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
		")"
);
const TEXT_TYPE =
	/^(text\/|application\/(x-)?(javascript|ecmascript|json|xml|xhtml\+xml)|image\/svg)/i;

function retarget(meta, body) {
	const here = self.location.origin;
	const pairs = meta.headers.map(([name, value]) => [name, value]);
	let from = "";
	for (const [, value] of pairs) {
		const found = SAVED_ORIGIN.exec(value);
		if (found && found[0] !== here) {
			from = found[0];
			break;
		}
	}
	const type = (pairs.find(([name]) => name === "content-type") || [])[1] || "";
	let text = null;
	if (body && TEXT_TYPE.test(type)) {
		text = new TextDecoder().decode(body);
		if (!from && text.includes(__uv$config.prefix)) {
			const found = SAVED_ORIGIN.exec(text);
			if (found && found[0] !== here) from = found[0];
		}
	}
	if (!from) return { headers: pairs, body };
	return {
		headers: pairs.map(([name, value]) => [name, value.split(from).join(here)]),
		body:
			text !== null && text.includes(from)
				? new TextEncoder().encode(text.split(from).join(here)).buffer
				: body,
	};
}

function replay(hit, req) {
	const { meta } = hit;
	const moved = retarget(meta, hit.body);
	const body = moved.body;
	const headers = new Headers();
	for (const [name, value] of moved.headers)
		try {
			headers.append(name, value);
		} catch (_) {}
	headers.delete("content-length");
	let status = meta.status;
	let statusText = meta.statusText;
	let data = NO_BODY.has(status) ? null : body;

	const range = req.headers.get("range");
	if (data && range && status === 200) {
		const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
		if (m && (m[1] || m[2])) {
			const total = data.byteLength;
			let start;
			let end;
			if (m[1] === "") {
				start = Math.max(0, total - Number(m[2]));
				end = total - 1;
			} else {
				start = Number(m[1]);
				end = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1);
			}
			if (start >= total || start > end)
				return new Response(null, {
					status: 416,
					headers: isolated(
						new Headers({ "content-range": `bytes */${total}` })
					),
				});
			data = data.slice(start, end + 1);
			status = 206;
			statusText = "Partial Content";
			headers.set("content-range", `bytes ${start}-${end}/${total}`);
		}
	}
	if (data) {
		headers.set("content-length", String(data.byteLength));
		headers.set("accept-ranges", "bytes");
	}
	headers.set("x-uv-saved", "1");
	return new Response(data, { status, statusText, headers: isolated(headers) });
}

async function lookup(req, key, loose) {
	try {
		return await UVStore.find(key, req.method === "GET" ? loose : "");
	} catch (_) {
		return null;
	}
}

function missing(req, target) {
	const page = req.destination === "document" || req.destination === "iframe";
	if (!page)
		return new Response(null, {
			status: 504,
			statusText: "Not saved",
			headers: isolated(new Headers({ "x-uv-saved": "miss" })),
		});
	const safe = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
	const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not saved</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111;color:#fff;font:15px/1.5 Roboto,Arial,sans-serif}
main{max-width:460px;padding:24px}h1{font-size:20px;font-weight:500;margin:0 0 8px}p{margin:0 0 10px;color:rgba(255,255,255,.62)}
code{display:block;word-break:break-all;color:rgba(255,255,255,.85);margin:12px 0}a{color:#fff}</style></head>
<body><main><h1>This page wasn't saved</h1><p>It isn't in the saved copy, and the site can't be reached right now.</p><code>${safe(target)}</code>
<p>Go back, or open another saved site from the <a href="/" target="_top">home page</a>.</p></main></body></html>`;
	return new Response(html, {
		status: 504,
		headers: isolated(
			new Headers({ "content-type": "text/html; charset=utf-8" })
		),
	});
}

function tracer(address, verbose) {
	"use strict";
	if (self.__uvTrace) return;
	self.__uvTrace = true;

	const nativeFetch = self.fetch;
	const endpoint = location.origin + "/api/log";
	let queue = [];
	let timer = null;
	function flush() {
		timer = null;
		if (!queue.length) return;
		const body = JSON.stringify({ events: queue });
		queue = [];
		try {
			nativeFetch
				.call(self, endpoint, {
					method: "POST",
					body,
					keepalive: true,
					credentials: "omit",
				})
				.catch(() => {});
		} catch (_) {}
	}
	if (verbose) {
		document.addEventListener("visibilitychange", flush);
		window.addEventListener("pagehide", flush);
	}
	const getAttr = Element.prototype.getAttribute;
	const setAttr = Element.prototype.setAttribute;
	const counts = { all: 0, console: 0, message: 0, iframe: 0 };

	function real(address) {
		try {
			const c = self.__uv$config;
			const base = location.origin + c.prefix;
			const text = String(address);
			if (text.indexOf(base) === 0)
				return c.decodeUrl(text.slice(base.length).split("#")[0]);
		} catch (_) {}
		return String(address);
	}
	function send(kind, msg) {
		if (!verbose || counts.all++ > 250) return;
		queue.push({ kind, page: address, msg: String(msg).slice(0, 500) });
		if (queue.length >= 20) flush();
		else if (!timer) timer = setTimeout(flush, 500);
	}
	function brief(value) {
		try {
			if (typeof value === "string") return "text " + value.slice(0, 80);
			if (value && typeof value === "object") {
				for (const key of ["type", "event", "action", "name", "method", "cmd"])
					if (typeof value[key] === "string")
						return key + "=" + value[key].slice(0, 60);
				return "{" + Object.keys(value).slice(0, 6).join(",") + "}";
			}
			return typeof value;
		} catch (_) {
			return "?";
		}
	}

	if (verbose) {
		send("frame", "started" + (self.crossOriginIsolated ? " (isolated)" : ""));
		document.addEventListener("DOMContentLoaded", () =>
			send("frame", "DOMContentLoaded")
		);
		window.addEventListener("load", () => send("frame", "load"));
		setTimeout(() => {
			if (document.readyState !== "complete")
				send("frame", "still loading after 20s (" + document.readyState + ")");
		}, 20000);

		window.addEventListener(
			"error",
			(event) => {
				const el = event.target;
				if (el && el !== window && el.tagName) {
					const address =
						getAttr.call(el, "src") || getAttr.call(el, "href") || "";
					send(
						"resource",
						el.tagName.toLowerCase() + " failed: " + real(address)
					);
				} else {
					send(
						"error",
						event.message +
							" (" +
							real(event.filename || "") +
							":" +
							event.lineno +
							")"
					);
				}
			},
			true
		);
		window.addEventListener("unhandledrejection", (event) => {
			const r = event.reason;
			send("rejection", (r && (r.stack || r.message)) || String(r));
		});
		for (const level of ["error", "warn"]) {
			const original = console[level];
			console[level] = function () {
				try {
					if (counts.console++ < 40)
						send(
							"console." + level,
							Array.prototype.slice
								.call(arguments)
								.map((a) => (a && a.message) || String(a))
								.join(" ")
						);
				} catch (_) {}
				return original.apply(this, arguments);
			};
		}
		window.addEventListener(
			"message",
			(event) => {
				if (counts.message++ >= 30) return;
				const from =
					event.source === window.parent
						? "parent"
						: event.source === window
							? "self"
							: "other frame";
				send("message", "from " + from + ": " + brief(event.data));
			},
			true
		);
	}

	function checkFrame(el) {
		try {
			const raw = getAttr.call(el, "src");
			if (!raw || !/^https?:/i.test(raw)) return;
			if (new URL(raw, location.href).origin !== location.origin) {
				const c = self.__uv$config;
				setAttr.call(el, "src", location.origin + c.prefix + c.encodeUrl(raw));
				send("frame", "iframe address was not proxied, fixed: " + raw);
			} else if (counts.iframe++ < 20) {
				send("frame", "iframe added: " + real(raw));
			}
		} catch (_) {}
	}
	if (verbose) {
		document.addEventListener(
			"load",
			(event) => {
				try {
					const el = event.target;
					if (!el || el.tagName !== "IFRAME" || el.hasAttribute("sandbox"))
						return;
					const raw = getAttr.call(el, "src");
					if (!raw || !/^https?:/i.test(raw)) return;
					let doc = null;
					try {
						doc = el.contentDocument;
					} catch (_) {
						doc = null;
					}
					if (!doc)
						send(
							"frame",
							"iframe not reachable after load (blocked or error page): " +
								real(raw)
						);
				} catch (_) {}
			},
			true
		);
	}
	new MutationObserver((records) => {
		for (const record of records) {
			if (record.type === "attributes") {
				if (record.target.tagName === "IFRAME") checkFrame(record.target);
				continue;
			}
			for (const node of record.addedNodes) {
				if (node.nodeType !== 1) continue;
				if (node.tagName === "IFRAME") checkFrame(node);
				if (node.querySelectorAll)
					for (const frame of node.querySelectorAll("iframe"))
						checkFrame(frame);
			}
		}
	}).observe(document, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ["src"],
	});
}

const TRACER_SOURCE = tracer.toString();

function injectTracer(res, target) {
	const destination = res.request.request.destination;
	if (destination !== "document" && destination !== "iframe") return;
	if (typeof res.body !== "string") return;
	const type = (flattenHeaders(res.headers).find(
		([k]) => k === "content-type"
	) || [])[1];
	if (!type || !/^text\/html/i.test(type)) return;
	const head = /<head(\s[^>]*)?>/i.exec(res.body);
	if (!head) return;
	const at = head.index + head[0].length;
	const arg = JSON.stringify(String(target || "")).replace(/</g, "\\u003c");
	const tag =
		"<script>(" + TRACER_SOURCE + ")(" + arg + "," + DEBUG + ");</script>";
	res.body = res.body.slice(0, at) + tag + res.body.slice(at);
}

const AD_HOSTS = [
	"doubleclick.net",
	"googlesyndication.com",
	"googleadservices.com",
	"adservice.google.com",
	"imasdk.googleapis.com",
	"2mdn.net",
	"adnxs.com",
	"rubiconproject.com",
	"pubmatic.com",
	"openx.net",
	"criteo.com",
	"taboola.com",
	"outbrain.com",
	"amazon-adsystem.com",
	"bat.bing.com",
];
const GOOGLE_AD_PATH = /^\/(pagead|ads|ccm)\//;

function isAd(target) {
	try {
		const url = new URL(target);
		const host = url.hostname;
		if (AD_HOSTS.some((d) => host === d || host.endsWith("." + d))) return true;
		return (
			/^www\.google\.[a-z.]+$/.test(host) && GOOGLE_AD_PATH.test(url.pathname)
		);
	} catch (_) {
		return false;
	}
}

function blocked(req) {
	const frame = req.destination === "document" || req.destination === "iframe";
	if (!frame) return Response.error();
	return new Response("", {
		status: 200,
		headers: isolated(
			new Headers({ "content-type": "text/html; charset=utf-8" })
		),
	});
}

const netlog = [];
const BOOT = Math.random().toString(36).slice(2, 8);
const unsent = new Set();
let sendTimer = null;

const PUBLIC_FIELDS = [
	"n",
	"t",
	"method",
	"url",
	"from",
	"leak",
	"kind",
	"mode",
	"state",
	"status",
	"ms",
	"error",
	"bytes",
	"body",
	"bodyError",
	"lastByte",
	"type",
	"peek",
	"probe",
	"problem",
];

function report(entry) {
	if (!DEBUG) return;
	unsent.add(entry);
	if (!sendTimer) sendTimer = setTimeout(sendReports, 1000);
}

async function sendReports() {
	sendTimer = null;
	if (!unsent.size) return;
	const batch = [...unsent].slice(0, 200);
	const requests = batch.map((entry) => {
		unsent.delete(entry);
		entry.rep = Date.now();
		const copy = {};
		for (const field of PUBLIC_FIELDS)
			if (entry[field] !== undefined) copy[field] = entry[field];
		return copy;
	});
	try {
		await fetch("/api/log", {
			method: "POST",
			body: JSON.stringify({ boot: BOOT, requests, sentAt: Date.now() }),
			keepalive: true,
		});
	} catch (_) {}
	if (unsent.size) sendTimer = setTimeout(sendReports, 1000);
}

function classify(entry, now) {
	if (entry.state === "pending")
		return now - entry.t > 5000 ? "no response after 5s" : "";
	if (entry.state === "error")
		return "failed" + (entry.error ? ": " + entry.error : "");
	if (entry.state === "missing") return "not saved";
	if (entry.body === "streaming" && now - entry.lastByte > 10000)
		return "download stalled after " + Math.round(entry.bytes / 1024) + " KB";
	if (entry.body === "error") return "download failed: " + entry.bodyError;
	if (entry.status >= 400) return "HTTP " + entry.status;
	return "";
}

function sweep() {
	const now = Date.now();
	for (const entry of netlog.slice(-300)) {
		const problem = classify(entry, now);
		const slow = entry.state === "pending" || entry.body === "streaming";
		if (problem !== (entry.problem || "")) {
			entry.problem = problem;
			report(entry);
		} else if (slow && now - (entry.rep || entry.t) > 30000) {
			report(entry);
		}
	}
}
if (DEBUG) setInterval(sweep, 4000);

function logRequest(req, target, mode, leak) {
	if (!DEBUG) return { t: Date.now(), url: target };
	const entry = {
		n: nextId++,
		t: Date.now(),
		method: req.method,
		url: target,
		from: hostOf(req.referrer && decodeTarget(req.referrer)),
		leak: !!leak,
		kind: req.destination || "fetch",
		mode,
		state: "pending",
		status: 0,
		ms: 0,
		error: "",
	};
	if (DEBUG) {
		netlog.push(entry);
		if (netlog.length > LOG_MAX) netlog.shift();
		report(entry);
	}
	return entry;
}

function logDone(entry, state, status, error) {
	entry.state = state;
	entry.status = status || 0;
	entry.ms = Date.now() - entry.t;
	if (error)
		entry.error = String((error && error.message) || error).slice(0, 200);
	if (DEBUG) {
		entry.problem = classify(entry, Date.now());
		report(entry);
	}
}

const PROBE_TERMS = (CFG.debug && CFG.debug.probeTerms) || [];
const PEEK_HOSTS = (() => {
	const hosts = ((CFG.debug && CFG.debug.peekHosts) || []).map((h) =>
		String(h).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	);
	return hosts.length
		? new RegExp("(^|\\.)(" + hosts.join("|") + ")$", "i")
		: null;
})();

function probe(entry, body) {
	try {
		const notes = [];
		for (const term of PROBE_TERMS) {
			let at = body.indexOf(term);
			for (let n = 0; at !== -1 && n < 2; n++) {
				notes.push(
					term +
						" @" +
						at +
						": " +
						body.slice(Math.max(0, at - 260), at + 200).replace(/\s+/g, " ")
				);
				at = body.indexOf(term, at + term.length);
			}
		}
		if (/<html|<!doctype html/i.test(body.slice(0, 300)))
			for (const m of body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))
				notes.push(
					"script " +
						m[1].trim().slice(0, 100) +
						" | " +
						m[2].length +
						"B | " +
						m[2].slice(0, 100).replace(/\s+/g, " ")
				);
		if (notes.length) entry.probe = notes.slice(0, 40);
	} catch (_) {}
}

function peek(entry, res) {
	if (!DEBUG) return;
	try {
		const type = res.headers.get("content-type") || "";
		entry.type = type.split(";")[0];
		if (!PEEK_HOSTS || !res.body || !PEEK_HOSTS.test(hostOf(entry.url))) return;
		if (!/json|javascript|html|text/i.test(type)) return;
		const reader = res.clone().body.getReader();
		reader
			.read()
			.then(({ value }) => {
				if (value) {
					entry.peek = new TextDecoder()
						.decode(value.slice(0, 160))
						.replace(/\s+/g, " ");
					report(entry);
				}
				reader.cancel().catch(() => {});
			})
			.catch(() => {});
	} catch (_) {}
}

function trackBody(entry, res) {
	if (!res || !res.body || typeof TransformStream === "undefined") return res;
	const expect = Number(res.headers.get("content-length")) || 0;
	if (!DEBUG && expect < WATCH_MIN_BYTES) return res;
	entry.bytes = 0;
	entry.body = "streaming";
	entry.lastByte = Date.now();
	const counter = new TransformStream({
		transform(chunk, controller) {
			entry.bytes += chunk.byteLength || 0;
			entry.lastByte = Date.now();
			controller.enqueue(chunk);
		},
		flush() {
			entry.body = "complete";
			entry.bodyMs = Date.now() - entry.t;
			report(entry);
		},
	});
	if (expect) {
		const watch = setInterval(() => {
			if (entry.body !== "streaming") return clearInterval(watch);
			if (entry.bytes < expect && Date.now() - entry.lastByte > BODY_IDLE_MS) {
				clearInterval(watch);
				resetTransport();
			}
		}, 5000);
	}
	res.body.pipeTo(counter.writable).catch((err) => {
		const text = String((err && err.message) || err || "");
		if (err == null || !text || /abort|cancel/i.test(text)) {
			entry.body = "cancelled";
		} else {
			entry.body = "error";
			entry.bodyError = text.slice(0, 160);
		}
		entry.problem = classify(entry, Date.now());
		report(entry);
	});
	return new Response(counter.readable, {
		status: res.status,
		statusText: res.statusText,
		headers: res.headers,
	});
}

function peel(target) {
	const prefix = __uv$config.prefix;
	if (!target.includes(prefix)) return target;
	for (let i = 0; i < 4; i++) {
		let rest = null;
		if (target.startsWith(ORIGIN_PREFIX)) {
			rest = target.slice(ORIGIN_PREFIX.length);
		} else {
			try {
				const url = new URL(target);
				if (url.pathname.startsWith(prefix))
					rest = url.pathname.slice(prefix.length);
			} catch (_) {}
		}
		if (rest === null) break;
		const inner = decodeTarget(ORIGIN_PREFIX + rest);
		if (!inner) break;
		target = inner;
	}
	return target;
}

async function reaim(req, address) {
	const init = {
		method: req.method,
		headers: req.headers,
		mode: req.mode === "no-cors" ? "same-origin" : req.mode,
		credentials: req.credentials,
		redirect: req.redirect,
		cache: req.cache,
	};
	if (req.method !== "GET" && req.method !== "HEAD") {
		try {
			init.body = await req.clone().arrayBuffer();
		} catch (_) {
			return null;
		}
	}
	try {
		return new Request(address, { ...init, referrer: req.referrer });
	} catch (_) {
		try {
			return new Request(address, init);
		} catch (err) {
			return null;
		}
	}
}

const cacheIndex = new Map();
let cacheTotal = 0;
let indexTimer = null;

const cacheReady = (async () => {
	if (!HTTP_CACHE) return;
	try {
		const saved = await UVStore.getMeta("http-cache");
		for (const [url, size, exp, used] of saved || []) {
			cacheIndex.set(url, { size, exp, used });
			cacheTotal += size;
		}
	} catch (_) {
		cacheIndex.clear();
		cacheTotal = 0;
	}
})();

function saveIndexSoon() {
	if (indexTimer) return;
	indexTimer = setTimeout(async () => {
		indexTimer = null;
		try {
			await UVStore.setMeta(
				"http-cache",
				[...cacheIndex].map(([url, m]) => [url, m.size, m.exp, m.used])
			);
		} catch (_) {}
	}, 3000);
}

const CACHEABLE_DESTINATIONS = new Set([
	"script",
	"style",
	"image",
	"font",
	"audio",
	"video",
	"worker",
	"sharedworker",
	"track",
	"manifest",
	"",
]);

function cacheableRequest(req) {
	if (!HTTP_CACHE || req.method !== "GET" || req.mode === "navigate")
		return false;
	if (req.headers.has("range") || req.headers.has("authorization"))
		return false;
	if (["no-store", "reload", "no-cache"].includes(req.cache)) return false;
	return CACHEABLE_DESTINATIONS.has(req.destination);
}

function freshnessMs(headers) {
	const control = (headers.get("cache-control") || "").toLowerCase();
	if (/no-store|no-cache|private/.test(control)) return 0;
	const vary = (headers.get("vary") || "")
		.toLowerCase()
		.split(",")
		.map((v) => v.trim())
		.filter(Boolean);
	if (vary.some((v) => v !== "accept-encoding" && v !== "origin")) return 0;
	let seconds = 0;
	const shared = /s-maxage=(\d+)/.exec(control);
	const own = /max-age=(\d+)/.exec(control);
	if (shared) seconds = Number(shared[1]);
	else if (own) seconds = Number(own[1]);
	else {
		const expires = Date.parse(headers.get("expires") || "");
		const date = Date.parse(headers.get("date") || "") || Date.now();
		if (!Number.isNaN(expires)) seconds = (expires - date) / 1000;
	}
	seconds -= Number(headers.get("age")) || 0;
	return seconds > 0 ? Math.min(seconds, 30 * 86400) * 1000 : 0;
}

async function cacheDrop(url, alsoStored = true) {
	const meta = cacheIndex.get(url);
	if (meta) {
		cacheTotal -= meta.size;
		cacheIndex.delete(url);
		saveIndexSoon();
	}
	if (alsoStored) {
		try {
			await (await caches.open(HTTP_CACHE_NAME)).delete(url);
		} catch (_) {}
	}
}

async function cacheLookup(req) {
	await cacheReady;
	const meta = cacheIndex.get(req.url);
	if (!meta) return null;
	if (meta.exp <= Date.now()) {
		cacheDrop(req.url);
		return null;
	}
	let hit = null;
	try {
		hit = await (await caches.open(HTTP_CACHE_NAME)).match(req.url);
	} catch (_) {
		hit = null;
	}
	if (!hit) {
		cacheDrop(req.url, false);
		return null;
	}
	meta.used = Date.now();
	saveIndexSoon();
	return hit;
}

async function cacheEvict() {
	if (cacheTotal <= HTTP_CACHE_MAX && cacheIndex.size <= 5000) return;
	const oldestFirst = [...cacheIndex].sort((a, b) => a[1].used - b[1].used);
	for (const [url] of oldestFirst) {
		if (cacheTotal <= HTTP_CACHE_MAX * 0.9 && cacheIndex.size <= 4500) break;
		await cacheDrop(url);
	}
}

function cacheStore(req, res, event) {
	if (!res.body || res.status !== 200) return res;
	const lifetime = freshnessMs(res.headers);
	if (lifetime <= 0) return res;
	if ((Number(res.headers.get("content-length")) || 0) > HTTP_CACHE_ENTRY_MAX)
		return res;
	const [forPage, forCache] = res.body.tee();
	let size = 0;
	const counted = forCache.pipeThrough(
		new TransformStream({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > HTTP_CACHE_ENTRY_MAX) throw new Error("too big to cache");
				controller.enqueue(chunk);
			},
		})
	);
	const stored = new Response(counted, {
		status: res.status,
		statusText: res.statusText,
		headers: res.headers,
	});
	event.waitUntil(
		(async () => {
			try {
				await (await caches.open(HTTP_CACHE_NAME)).put(req.url, stored);
				const old = cacheIndex.get(req.url);
				if (old) cacheTotal -= old.size;
				cacheIndex.set(req.url, {
					size,
					exp: Date.now() + lifetime,
					used: Date.now(),
				});
				cacheTotal += size;
				saveIndexSoon();
				await cacheEvict();
			} catch (_) {}
		})()
	);
	return new Response(forPage, {
		status: res.status,
		statusText: res.statusText,
		headers: res.headers,
	});
}

const WARM_WAIT = 2000;
const WARM_IDLE = 25000;
const origins = new Map();

async function openOrigin(target) {
	const none = () => {};
	if (!WARM_CONNECTIONS) return none;
	let origin;
	try {
		const url = new URL(target);
		if (url.protocol !== "http:" && url.protocol !== "https:") return none;
		origin = url.origin;
	} catch (_) {
		return none;
	}
	const known = origins.get(origin);
	if (known && known.pending) {
		await known.pending;
		return none;
	}
	if (known && Date.now() - known.last < WARM_IDLE) {
		known.last = Date.now();
		return none;
	}
	let release;
	const pending = new Promise((resolve) => (release = resolve));
	const state = { last: Date.now(), pending };
	origins.set(origin, state);
	const timer = setTimeout(done, WARM_WAIT);
	function done() {
		clearTimeout(timer);
		if (state.pending === pending) state.pending = null;
		state.last = Date.now();
		release();
	}
	return done;
}

async function handleProxied(event, { leak = false } = {}) {
	const req = event.request;
	let target = decodeTarget(req.url);
	if (!target) {
		let shown = req.url;
		try {
			shown = __uv$config.decodeUrl(
				req.url.slice(ORIGIN_PREFIX.length).split("#")[0]
			);
		} catch (_) {}
		const entry = logRequest(req, String(shown).slice(0, 300), "live", false);
		try {
			const r = await uv.fetch(event);
			logDone(entry, "done", r.status);
			return r;
		} catch (err) {
			logDone(entry, "error", 0, err);
			throw err;
		}
	}

	const real = peel(target);
	if (real !== target) {
		const address = ORIGIN_PREFIX + __uv$config.encodeUrl(real);
		logDone(logRequest(req, real, "live", true), "unwrapped", 0);
		if (req.mode === "navigate")
			return new Response(null, {
				status: 302,
				headers: isolated(new Headers({ location: address })),
			});
		const fixed = await reaim(req, address);
		if (fixed)
			return handleProxied(
				{ request: fixed, waitUntil: (p) => event.waitUntil(p) },
				{ leak: true }
			);
		target = real;
	}

	if (BLOCK_ADS && isAd(target)) {
		logDone(logRequest(req, target, "blocked", leak), "blocked", 0);
		return blocked(req);
	}

	const entry = logRequest(req, target, "live", leak);
	if (cacheableRequest(req)) {
		const hit = await cacheLookup(req);
		if (hit) {
			logDone(entry, "cached", hit.status);
			return hit;
		}
	}
	let session = null;
	let key = "";
	let loose = "";
	if (SAVED_SITES) {
		try {
			session = await pickSession(req, target);
			entry.mode = session ? session.mode : "live";
			key = req.method + " " + target + (await bodyTag(req));
			loose = looseKey(req.method, target);
		} catch (err) {
			session = null;
			key = req.method + " " + target;
			loose = key;
		}
	}
	const mode = SAVED_SITES && session ? session.mode : "live";
	const online = self.navigator.onLine !== false;

	if (SAVED_SITES && (mode === "replay" || !online)) {
		const hit = await lookup(req, key, loose);
		if (hit) {
			logDone(entry, "saved", hit.meta.status);
			return replay(hit, req);
		}
		if (!online) {
			logDone(entry, "missing", 504);
			return missing(req, target);
		}
	}

	const ctx = {
		id: nextId++,
		req,
		key,
		loose,
		target,
		entry,
		session: mode === "capture" && !session.full ? session : null,
		pending: [],
		error: null,
	};
	inflight.set(ctx.id, ctx);
	ctxByRequest.set(req, ctx);
	const connected = await openOrigin(target);
	let res;
	try {
		res = await uv.fetch(event);
	} catch (err) {
		logDone(entry, "error", 0, err);
		throw err;
	} finally {
		connected();
		inflight.delete(ctx.id);
	}
	if (ctx.pending.length) event.waitUntil(Promise.allSettled(ctx.pending));
	if (SAVED_SITES && ctx.error) {
		const hit = await lookup(req, key, loose);
		if (hit) {
			logDone(entry, "saved", hit.meta.status, ctx.error);
			return replay(hit, req);
		}
		if (mode === "replay") {
			logDone(entry, "missing", 504, ctx.error);
			return missing(req, target);
		}
	}
	logDone(entry, ctx.error ? "error" : "done", res.status, ctx.error);
	if (!ctx.error && !ctx.noStore && cacheableRequest(req))
		res = cacheStore(req, res, event);
	peek(entry, res);
	try {
		return trackBody(entry, res);
	} catch (_) {
		return res;
	}
}

async function fromProxiedPage(event) {
	const req = event.request;
	if (req.referrer && req.referrer.startsWith(ORIGIN_PREFIX)) return true;
	if (!event.clientId) return false;
	const client = await self.clients.get(event.clientId).catch(() => null);
	return !!client && client.url.startsWith(ORIGIN_PREFIX);
}

async function handleLeak(event) {
	const req = event.request;
	let proxied = false;
	try {
		proxied = await fromProxiedPage(event);
	} catch (_) {
		proxied = false;
	}
	if (!proxied || req.mode === "navigate") return fetch(req);
	const address = ORIGIN_PREFIX + __uv$config.encodeUrl(req.url);
	const rerouted = await reaim(req, address);
	if (!rerouted) return fetch(req);
	return handleProxied(
		{ request: rerouted, waitUntil: (p) => event.waitUntil(p) },
		{ leak: true }
	);
}

self.addEventListener("fetch", (event) => {
	const req = event.request;
	if (req.url.startsWith(ORIGIN_PREFIX)) {
		event.respondWith(handleProxied(event));
		return;
	}
	const url = new URL(req.url);
	if (url.origin === self.location.origin) return;
	if (REROUTE_LEAKS && (url.protocol === "http:" || url.protocol === "https:"))
		event.respondWith(handleLeak(event));
});
