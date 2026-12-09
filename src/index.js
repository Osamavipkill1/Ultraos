import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { createServer } from "node:http";
import express from "express";
import compression from "compression";
import { server as wisp } from "@mercuryworkshop/wisp-js/server";

import { uvPath } from "@titaniumnetwork-dev/ultraviolet";
import { libcurlPath } from "@mercuryworkshop/libcurl-transport";
import { epoxyPath } from "@mercuryworkshop/epoxy-transport";
import { baremuxPath } from "@mercuryworkshop/bare-mux/node";

import { createSavedRouter } from "./saved.js";
import { loadConfig, publicConfig, root } from "./config.js";
import { AD_NOISE, createLogs } from "./logs.js";

process.env.NODE_ENV ??= "production";

const config = loadConfig();
const { debug } = config;
const logs = createLogs(config);

const publicDir = join(root, "public");
const app = express();
app.disable("x-powered-by");
if (config.compression) app.use(compression());
const cacheControl = config.disableCache ? "no-store" : "no-cache";
wisp.options.dns_result_order = config.dnsResultOrder;
app.use(["/uv/", "/libcurl/", "/baremux/", "/epoxy/"], (req, res, next) => {
	if (!req.path.startsWith("/service/")) {
		res.setHeader("Cache-Control", "no-cache");
		res.removeHeader("Pragma");
		res.removeHeader("Expires");
	}
	next();
});

const clientConfig = `self.ULTRAOS = Object.freeze(${JSON.stringify(publicConfig(config))});\n`;
app.get("/config.js", (req, res) => {
	res
		.type("application/javascript")
		.set("Cache-Control", cacheControl)
		.send(clientConfig);
});

const clientOf = (req) => {
	const forwarded = config.trustProxy && req.headers["x-forwarded-for"];
	const address = forwarded
		? String(forwarded).split(",")[0].trim()
		: req.socket.remoteAddress || "unknown";
	return address.replace(/^::ffff:/, "");
};

const unxor = (text) => {
	try {
		return decodeURIComponent(text)
			.split("")
			.map((c, i) => (i % 2 ? String.fromCharCode(c.charCodeAt(0) ^ 2) : c))
			.join("");
	} catch {
		return text;
	}
};
app.use("/uv/service/", (req, res) => {
	if (debug.enabled) {
		const h = req.headers;
		logs.addBypass(clientOf(req), {
			t: Date.now(),
			method: req.method,
			url: unxor(req.url.slice(1).split("#")[0]),
			dest: h["sec-fetch-dest"] || "",
			site: h["sec-fetch-site"] || "",
			origin: h.origin || "",
		});
	}
	res.status(404).type("text/plain").send("Not handled by the service worker");
});

if (debug.enabled) {
	app.post(
		"/api/log",
		express.text({ type: () => true, limit: "1mb" }),
		(req, res) => {
			try {
				const body = JSON.parse(req.body || "{}");
				const client = clientOf(req);
				logs.addRequests(client, body.boot, body.requests, body.sentAt);
				logs.addEvents(client, body.events);
			} catch {}
			res.status(204).end();
		}
	);
	app.get("/api/logs", (req, res) => {
		if (req.query.v && Number(req.query.v) === logs.version())
			return res
				.set("Cache-Control", "no-store")
				.json({ unchanged: true, now: Date.now() });
		const limit = Math.min(parseInt(req.query.limit) || 500, debug.maxRequests);
		res.set("Cache-Control", "no-store").json({
			...logs.snapshot(limit),
			noise: AD_NOISE.source,
			config: {
				port: config.port,
				adBlocker: config.adBlocker,
				savedSites: config.savedSites,
				rerouteLeaks: config.rerouteLeaks,
				crossOriginIsolation: config.crossOriginIsolation,
				logFile: debug.logFile,
				reportFilter: debug.reportFilter,
			},
		});
	});
	app.post("/api/logs/clear", (req, res) => {
		logs.clear();
		res.status(204).end();
	});
}

if (config.savedSites)
	app.use("/api/saved", await createSavedRouter(config.savedSitesDir));

const notFound = (res) => {
	res.status(404);
	res.sendFile("404.html", { root: publicDir });
};
if (!debug.enabled)
	app.use((req, res, next) =>
		req.path === "/debug.html" ? notFound(res) : next()
	);
app.use(express.static(publicDir));

const UV_PATCHES = {
	"uv.handler.js": [
		{
			name: "Immer drafts (setSource)",
			pattern:
				/value:function\((\w+)\)\{return (\w+)\.nativeMethods\.isExtensible\(this\)\?\(\2\.nativeMethods\.defineProperty\(this,(\w+)\.methods\.source,\{value:\1,writable:!0,enumerable:!1\}\),this\):this\}/,
			replace:
				"value:function($1){try{return $2.nativeMethods.isExtensible(this)?($2.nativeMethods.defineProperty(this,$3.methods.source,{value:$1,writable:!0,enumerable:!1}),this):this}catch(_){return this}}",
		},
	],
	"uv.bundle.js": [
		{
			name: "import.meta.url",
			pattern:
				/function (\w+)\((\w+)\)\{let\{js:(\w+)\}=\2;\3\.on\("ImportExpression",/,
			replace:
				'function $1($2){let{js:$3}=$2;$3.on("MemberExpression",(r,n,u)=>{if(u!=="rewrite"||!r.object||r.object.type!=="MetaProperty"||!r.property||r.property.name!=="url")return!1;n.changes.push({node:"__uv.sourceUrl(",start:r.start,end:r.start}),r.iterateEnd=function(){n.changes.push({node:")",start:r.end,end:r.end})}});$3.on("ImportExpression",',
		},
		{
			name: "dynamic import()",
			pattern:
				/rewriteImport\((\w+),(\w+),(\w+)=this\.meta\)\{return this\.rewriteUrl\(\1,\{\.\.\.\3,base:\2\}\)\}/,
			replace:
				"rewriteImport($1,$2,$3=this.meta){const s=String($2);if(/^(blob|data|about):/i.test(s.trim()))return s;return this.rewriteUrl(s,{...$3,base:$1})}",
		},
	],
};
const patchedUv = new Map();
for (const [file, patches] of Object.entries(UV_PATCHES)) {
	app.get("/uv/" + file, async (req, res, next) => {
		try {
			if (!patchedUv.has(file)) {
				let source = await readFile(join(uvPath, file), "utf8");
				for (const { name, pattern, replace } of patches) {
					if (pattern.test(source)) source = source.replace(pattern, replace);
					else
						console.warn(
							`${file} has a different layout than expected: the "${name}" fix was not applied`
						);
				}
				patchedUv.set(file, source);
			}
			res.type("application/javascript").send(patchedUv.get(file));
		} catch {
			next();
		}
	});
}
app.use("/uv/", express.static(uvPath));
app.use("/libcurl/", express.static(libcurlPath));
if (config.transport === "epoxy") app.use("/epoxy/", express.static(epoxyPath));
app.use("/baremux/", express.static(baremuxPath));

app.use((req, res) => notFound(res));

const server = createServer();

const isolate = config.crossOriginIsolation;

server.on("request", (req, res) => {
	if (config.disableCache) {
		res.setHeader(
			"Cache-Control",
			"no-store, no-cache, must-revalidate, max-age=0"
		);
		res.setHeader("Pragma", "no-cache");
		res.setHeader("Expires", "0");
	} else {
		res.setHeader("Cache-Control", "no-cache");
	}
	if (isolate) {
		res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
		res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
	}
	app(req, res);
});
server.on("upgrade", (req, socket, head) => {
	if (req.url.endsWith("/wisp/")) {
		wisp.routeRequest(req, socket, head);
		return;
	}
	socket.end();
});

server.on("listening", () => {
	const address = server.address();

	console.log(`Settings: ${config.file}`);
	if (config.savedSites)
		console.log(`Saved sites are stored in ${config.savedSitesDir}`);
	if (debug.enabled)
		console.log(
			`Debug page: /debug.html, problems are written to ${debug.logFile}`
		);
	console.log("Listening on:");
	console.log(`\thttp://localhost:${address.port}`);
	console.log(`\thttp://${hostname()}:${address.port}`);
	console.log(
		`\thttp://${
			address.family === "IPv6" ? `[${address.address}]` : address.address
		}:${address.port}`
	);
});

server.on("error", (err) => {
	const reasons = {
		EADDRINUSE: `port ${config.port} is already in use`,
		EACCES: `no permission to use port ${config.port} (use a port above 1024 or run as root)`,
	};
	console.error(`Could not start: ${reasons[err.code] || err.message}`);
	process.exit(1);
});

process.on("uncaughtException", (err) => console.error("uncaught:", err));
process.on("unhandledRejection", (err) => console.error("unhandled:", err));

let closing = false;
function shutdown(signal) {
	if (closing) return;
	closing = true;
	console.log(`${signal} received: closing HTTP server`);
	logs.flushNow();
	server.close(() => process.exit(0));
	server.closeAllConnections?.();
	setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

server.listen({ port: config.port });
