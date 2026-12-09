import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));

const defaults = {
	port: 80,
	adBlocker: true,
	savedSites: false,
	savedSitesDir: "data/saved",
	rerouteLeaks: true,
	crossOriginIsolation: false,
	trustProxy: false,
	compression: true,
	disableCache: true,
	transport: "libcurl",
	dnsResultOrder: "ipv4first",
	warmConnections: true,
	httpCache: {
		enabled: true,
		maxMB: 200,
		maxEntryMB: 60,
	},
	debug: {
		enabled: true,
		logFile: "logs.txt",
		maxLogFileMB: 5,
		logEverything: false,
		maxRequests: 2000,
		maxEvents: 1000,
		reportFilter: "crazygames",
		peekHosts: [],
		probeTerms: [],
	},
};

const kind = (value) => (Array.isArray(value) ? "array" : typeof value);

function merge(base, given, path = "") {
	const out = { ...base };
	for (const [key, value] of Object.entries(given || {})) {
		if (!(key in base)) {
			console.warn(`config.json: unknown setting "${path}${key}" ignored`);
		} else if (kind(value) !== kind(base[key])) {
			console.warn(
				`config.json: "${path}${key}" should be a ${kind(base[key])}, using the default`
			);
		} else if (kind(value) === "object") {
			out[key] = merge(base[key], value, `${path}${key}.`);
		} else {
			out[key] = value;
		}
	}
	return out;
}

export function loadConfig() {
	const file = process.env.CONFIG || join(root, "config.json");
	let given = {};
	try {
		given = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		console.warn(
			`config.json: could not read ${file} (${err.message}), using the defaults`
		);
	}
	const config = merge(defaults, given);
	if (!["libcurl", "epoxy"].includes(config.transport)) {
		console.warn(
			`config.json: "transport" must be libcurl or epoxy, using libcurl`
		);
		config.transport = "libcurl";
	}
	if (!["ipv4first", "ipv6first", "verbatim"].includes(config.dnsResultOrder)) {
		console.warn(
			`config.json: "dnsResultOrder" must be ipv4first, ipv6first or verbatim, using ipv4first`
		);
		config.dnsResultOrder = "ipv4first";
	}
	const here = (path) => (isAbsolute(path) ? path : join(root, path));
	config.savedSitesDir = here(config.savedSitesDir);
	config.debug.logFile = here(config.debug.logFile);
	config.file = file;
	return config;
}

export function publicConfig(config) {
	return {
		adBlocker: config.adBlocker,
		savedSites: config.savedSites,
		rerouteLeaks: config.rerouteLeaks,
		warmConnections: config.warmConnections,
		transport: config.transport,
		httpCache: config.httpCache,
		debug: {
			enabled: config.debug.enabled,
			maxRequests: config.debug.maxRequests,
			peekHosts: config.debug.peekHosts,
			probeTerms: config.debug.probeTerms,
		},
	};
}
