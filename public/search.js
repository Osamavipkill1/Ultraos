"use strict";

const SAVED_SITES_ENABLED = !!(self.ULTRAOS && self.ULTRAOS.savedSites);

function search(input, template) {
	try {
		return new URL(input).toString();
	} catch (err) {}

	try {
		const url = new URL(`http://${input}`);

		if (url.hostname.includes(".")) return url.toString();
	} catch (err) {}

	return template.replace("%s", encodeURIComponent(input));
}

function readParams(query = location.search) {
	const out = { p: "", s: false, o: false };
	let reading = false;
	for (const part of query.replace(/^\?/, "").split("&")) {
		const eq = part.indexOf("=");
		const name = eq === -1 ? part : part.slice(0, eq);
		const value = eq === -1 ? "" : part.slice(eq + 1);
		if (name === "p") {
			out.p = value;
			reading = true;
		} else if (
			(name === "s" || name === "o") &&
			/^(true|false|1|0)?$/i.test(value)
		) {
			out[name] = value === "" || /^(true|1)$/i.test(value);
		} else if (reading) {
			out.p += "&" + part;
		}
	}
	try {
		out.p = decodeURIComponent(out.p);
	} catch (err) {}
	return out;
}

function pageUrl(target, { save = false, offline = false } = {}) {
	const readable = encodeURIComponent(target).replace(
		/%(3A|2F|3F|3D|40|2C|3B|24)/gi,
		(_, hex) => String.fromCharCode(parseInt(hex, 16))
	);
	return (
		"/?p=" + readable + (save ? "&s=true" : "") + (offline ? "&o=true" : "")
	);
}

function withoutHash(url) {
	const i = url.indexOf("#");
	return i === -1 ? url : url.slice(0, i);
}

function hostName(url) {
	try {
		return new URL(url).host;
	} catch (err) {
		return "";
	}
}

function formatBytes(bytes) {
	if (bytes < 1024) return bytes + " B";
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return value.toFixed(value >= 10 ? 0 : 1) + " " + units[unit];
}
