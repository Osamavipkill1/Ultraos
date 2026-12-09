"use strict";

const form = document.getElementById("uv-form");

const address = document.getElementById("uv-address");

const searchEngine = document.getElementById("uv-search-engine");

const error = document.getElementById("uv-error");

const errorCode = document.getElementById("uv-error-code");

const frame = document.getElementById("uv-frame");
const pill = document.getElementById("uv-pill");
const pillLabel = document.getElementById("uv-pill-label");
const pillDetail = document.getElementById("uv-pill-detail");
const pillAction = document.getElementById("uv-pill-action");
const tabIcon = document.getElementById("tab-icon");
let connection = null;
try {
	connection = new BareMux.BareMuxConnection("/baremux/worker.js");
} catch (err) {}

const homeTitle = document.title;
const homeIcon = tabIcon.getAttribute("href");

const view = {
	url: "",
	current: "",
	save: false,
	offline: false,
	siteId: "",
	stats: null,
	problem: "",
	notice: "",
	noticeTimer: 0,
	tracking: false,
	lastTitle: "",
	refined: false,
};

form.addEventListener("submit", async (event) => {
	event.preventDefault();
	try {
		await launch(search(address.value, searchEngine.value));
	} catch (err) {}
});

async function launch(target, { save = false, offline = false } = {}) {
	try {
		await registerSW();
	} catch (err) {
		showRegisterError(err, error, errorCode);
		throw err;
	}
	error.replaceChildren();
	errorCode.textContent = "";

	if (!SAVED_SITES_ENABLED) {
		save = false;
		offline = false;
	}

	offline = offline && !save;
	view.url = view.current = target;
	view.save = save;
	view.offline = offline;
	view.problem = "";
	view.stats = null;
	view.siteId = withoutHash(target);

	if (save) {
		try {
			await UVStore.beginSite({
				id: view.siteId,
				url: view.siteId,
				title: hostName(target),
			});
			if (navigator.storage && navigator.storage.persist)
				navigator.storage.persist().catch(() => {});
		} catch (err) {
			view.problem =
				err && err.name === "QuotaExceededError" ? "quota" : "storage";
		}
	}
	if (offline) showSavedIcon();

	await announce(modeNow(), target);
	await prepareTransport(offline);

	document.body.classList.add("viewing");
	frame.style.display = "block";
	syncAddress(target);
	frame.src = __uv$config.prefix + __uv$config.encodeUrl(target);
	startTracking();
	renderPill();
}

async function announce(mode, page) {
	try {
		const registration = await navigator.serviceWorker.ready;
		if (!registration.active) return;
		const channel = new MessageChannel();
		const acknowledged = new Promise((resolve) => {
			channel.port1.onmessage = resolve;
			setTimeout(resolve, 1500);
		});
		registration.active.postMessage(
			{
				type: "uv-session",
				mode,
				siteId: mode === "capture" ? view.siteId : null,
				page,
			},
			[channel.port2]
		);
		await acknowledged;
	} catch (err) {}
}

function wispUrl() {
	return (
		(location.protocol === "https:" ? "wss" : "ws") +
		"://" +
		location.host +
		"/wisp/"
	);
}

async function ensureTransport() {
	if (!connection) throw new Error("The proxy connection is not available.");
	if ((await connection.getTransport()) !== transportPath()) {
		await connection.setTransport(transportPath(), [{ wisp: wispUrl() }]);
	}
}

function transportPath() {
	return self.ULTRAOS && self.ULTRAOS.transport === "epoxy"
		? "/epoxy/index.mjs"
		: "/libcurl/index.mjs";
}

async function resetTransport() {
	if (!connection) return;
	await connection.setTransport(transportPath(), [{ wisp: wispUrl() }]);
}

async function prepareTransport(optional) {
	const ready = ensureTransport();
	if (optional) {
		ready.catch(() => {});
		return;
	}
	try {
		await ready;
	} catch (err) {
		if (navigator.onLine !== false) {
			error.textContent = "Failed to start the connection to the proxy.";
			errorCode.textContent = String((err && err.message) || err);
		}
	}
}

function frameTarget() {
	try {
		const base = location.origin + __uv$config.prefix;
		const href = frame.contentWindow.location.href;
		if (!href.startsWith(base)) return "";
		let rest = href.slice(base.length);
		const hashAt = rest.indexOf("#");
		const hash = hashAt === -1 ? "" : rest.slice(hashAt);
		if (hashAt !== -1) rest = rest.slice(0, hashAt);
		const url = __uv$config.decodeUrl(rest) + hash;
		return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : "";
	} catch (err) {
		return "";
	}
}

function syncAddress(target) {
	const next = pageUrl(target, { save: view.save, offline: view.offline });
	if (location.pathname + location.search !== next)
		history.replaceState(null, "", next);
}

function frameTitle() {
	try {
		return (frame.contentDocument.title || "").trim();
	} catch (err) {
		return "";
	}
}

function tick() {
	const target = frameTarget();
	if (!target) return;
	if (target !== view.current) {
		view.current = target;
		syncAddress(target);
		announce(modeNow(), target);
	}
	const title = frameTitle() || hostName(target) || homeTitle;
	if (title !== view.lastTitle) {
		view.lastTitle = title;
		document.title = title;
	}
}

function modeNow() {
	return view.offline
		? "replay"
		: view.save && !view.problem
			? "capture"
			: "live";
}

function startTracking() {
	if (view.tracking) return;
	view.tracking = true;
	setInterval(tick, 300);
}

frame.addEventListener("load", () => {
	if (!view.url) return;
	tick();
	if (view.save && !view.refined) {
		view.refined = true;

		setTimeout(async () => {
			if (!(await refineSite())) setTimeout(refineSite, 4000);
		}, 1200);
	}
});

function setTabIcon(href) {
	tabIcon.setAttribute("href", href || homeIcon);
}

async function showSavedIcon() {
	try {
		const site = await UVStore.getSite(view.siteId);
		if (site && site.icon) setTabIcon(site.icon);
	} catch (err) {}
}

function realUrl(href, base) {
	const proxied = [
		location.origin + __uv$config.prefix,
		__uv$config.prefix,
	].find((p) => href.startsWith(p));
	if (proxied)
		return __uv$config.decodeUrl(withoutHash(href.slice(proxied.length)));
	return new URL(href, base).href;
}

function blobToDataUrl(blob) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

async function grabIcon(doc) {
	const base = withoutHash(view.current || view.url);
	const link = doc.querySelector(
		'link[rel~="icon" i], link[rel="shortcut icon" i]'
	);
	let target = "";
	try {
		const href = link && (link.href || link.getAttribute("href"));
		target = href ? realUrl(href, base) : new URL("/favicon.ico", base).href;
	} catch (err) {
		target = "";
	}
	if (!target) return "";
	const res = await fetch(__uv$config.prefix + __uv$config.encodeUrl(target));
	if (!res.ok) return "";
	let blob = await res.blob();
	if (!blob.size || blob.size > 128 * 1024) return "";
	if (!/^image\//.test(blob.type)) {
		const svg = /\.svg(\?|$)/i.test(target);
		blob = new Blob([blob], { type: svg ? "image/svg+xml" : "image/x-icon" });
	}
	return blobToDataUrl(blob);
}

async function refineSite() {
	if (!view.save || view.problem) return true;
	try {
		const doc = frame.contentDocument;
		if (!doc) return false;
		const title = (doc.title || "").trim();
		let icon = "";
		try {
			icon = await grabIcon(doc);
		} catch (err) {
			icon = "";
		}
		await UVStore.updateSite(view.siteId, { title, icon });
		if (icon) setTabIcon(icon);
		return Boolean(title && icon);
	} catch (err) {
		return false;
	}
}

function flash(text) {
	view.notice = text;
	clearTimeout(view.noticeTimer);
	view.noticeTimer = setTimeout(() => {
		view.notice = "";
		renderPill();
	}, 4500);
	renderPill();
}

function renderPill() {
	let state = "";
	let label = "";
	let detail = "";
	let action = "";
	if (view.save && view.problem) {
		state = "problem";
		label = "Saving stopped";
		detail =
			view.problem === "quota"
				? "This browser is out of storage"
				: "Storage isn't available here";
		action = "Done";
	} else if (view.save) {
		state = "saving";
		label = "Saving this site";
		detail = view.stats
			? `${view.stats.count} files, ${formatBytes(view.stats.size)}`
			: "Waiting for the page to load";
		action = "Done";
	} else if (view.offline) {
		state = "saved";
		label = "Saved copy";
		detail = "Opened from this browser";
		action = "Open live";
	}
	if (view.notice) {
		state = "notice";
		label = view.notice;
		detail = "";
		action = "";
	}
	pill.hidden = !state;
	pill.dataset.state = state;
	pillLabel.textContent = label;
	pillDetail.textContent = detail;
	pillDetail.hidden = !detail;
	pillAction.textContent = action;
	pillAction.hidden = !action;
}

pillAction.addEventListener("click", async () => {
	if (view.save) {
		view.save = false;
		const wasProblem = view.problem;
		view.problem = "";
		syncAddress(view.current || view.url);
		await announce("live", view.current || view.url);
		flash(wasProblem ? "Stopped" : "Saved. It's on the home page now");
	} else if (view.offline) {
		location.replace(pageUrl(view.current || view.url));
	}
});

if (navigator.serviceWorker)
	navigator.serviceWorker.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || !view.save) return;
		if (data.type === "uv-progress") {
			view.stats = { count: data.count, size: data.size };
			renderPill();
		} else if (data.type === "uv-error") {
			view.problem = data.code;
			renderPill();
		}
	});

if (navigator.serviceWorker)
	navigator.serviceWorker.addEventListener("message", async (event) => {
		if (!event.data || event.data.type !== "uv-reset-transport") return;
		try {
			await resetTransport();
		} catch (err) {}
		if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: true });
	});

let hiddenAt = 0;
addEventListener("online", () => {
	if (view.url) resetTransport().catch(() => {});
});
document.addEventListener("visibilitychange", () => {
	if (document.hidden) hiddenAt = Date.now();
	else if (view.url && hiddenAt && Date.now() - hiddenAt > 20000)
		resetTransport().catch(() => {});
});

addEventListener("pagehide", () => {
	const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
	if (worker && view.url) worker.postMessage({ type: "uv-session-end" });
});

addEventListener("pageshow", (event) => {
	if (!event.persisted) return;
	if (view.url) announce(modeNow(), view.current || view.url);
	else if (window.renderSavedSites) window.renderSavedSites();
});

(async function boot() {
	const params = readParams();
	if (!params.p) {
		if (window.renderSavedSites) window.renderSavedSites();
		return;
	}
	address.value = params.p;
	try {
		await launch(search(params.p, searchEngine.value), {
			save: params.s,
			offline: params.o,
		});
	} catch (err) {}
})();
