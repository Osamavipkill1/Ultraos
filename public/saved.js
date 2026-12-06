"use strict";

(function () {
	const section = document.getElementById("saved-sites");
	const list = document.getElementById("saved-list");
	const empty = document.getElementById("saved-empty");
	const usage = document.getElementById("saved-usage");
	const relative = new Intl.RelativeTimeFormat("en", {
		numeric: "auto",
		style: "short",
	});

	function ago(time) {
		const seconds = Math.round((time - Date.now()) / 1000);
		const steps = [
			["day", 86400],
			["hour", 3600],
			["minute", 60],
		];
		for (const [unit, size] of steps)
			if (Math.abs(seconds) >= size)
				return relative.format(Math.round(seconds / size), unit);
		return "just now";
	}

	function shortUrl(url) {
		try {
			const u = new URL(url);
			const path = u.pathname === "/" ? "" : u.pathname;
			return u.host + path + u.search;
		} catch (err) {
			return url;
		}
	}

	function el(tag, className, text) {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = text;
		return node;
	}

	function icon(site) {
		const box = el("span", "site-icon");
		if (/^data:image\//.test(site.icon || "")) {
			const img = document.createElement("img");
			img.alt = "";
			img.src = site.icon;
			box.append(img);
		} else {
			const host = hostName(site.url) || site.url;
			box.append(
				el(
					"span",
					"site-letter",
					host
						.replace(/^www\./, "")
						.charAt(0)
						.toUpperCase()
				)
			);
		}
		return box;
	}

	function trashIcon() {
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("viewBox", "0 0 16 16");
		svg.setAttribute("aria-hidden", "true");
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		path.setAttribute(
			"d",
			"M3.5 4.5h9m-7.5 0V3.2c0-.4.3-.7.7-.7h4.6c.4 0 .7.3.7.7v1.3m1 0-.5 8.2c0 .5-.4.8-.8.8H5.3c-.4 0-.8-.3-.8-.8L4 4.5"
		);
		path.setAttribute("fill", "none");
		path.setAttribute("stroke", "currentColor");
		path.setAttribute("stroke-width", "1.3");
		path.setAttribute("stroke-linecap", "round");
		path.setAttribute("stroke-linejoin", "round");
		svg.append(path);
		return svg;
	}

	function row(site) {
		const title = site.title || shortUrl(site.url);
		const item = el("li", "site");

		const link = el("a", "site-link");
		link.href = pageUrl(site.url, { offline: true });
		link.append(icon(site));
		const text = el("span", "site-text");
		text.append(
			el("span", "site-title", title),
			el("span", "site-url", shortUrl(site.url))
		);
		const meta = el("span", "site-meta");
		meta.append(
			el("span", "site-size", formatBytes(site.size)),
			el("span", "site-when", ago(site.updatedAt))
		);
		link.append(text, meta);

		const remove = el("button", "site-remove");
		remove.type = "button";
		remove.setAttribute("aria-label", `Remove ${title} from saved sites`);
		remove.append(trashIcon());

		const confirm = el("div", "site-confirm");
		confirm.hidden = true;
		const ask = el("span", "site-confirm-text", "Remove this saved copy?");
		const yes = el("button", "site-confirm-yes", "Remove");
		yes.type = "button";
		const no = el("button", "site-confirm-no", "Keep");
		no.type = "button";
		confirm.append(ask, yes, no);

		const toggle = (open) => {
			confirm.hidden = !open;
			link.inert = open;
			remove.hidden = open;
			if (open) no.focus();
			else remove.focus();
		};
		remove.addEventListener("click", () => toggle(true));
		no.addEventListener("click", () => toggle(false));
		confirm.addEventListener("keydown", (event) => {
			if (event.key === "Escape") toggle(false);
		});
		yes.addEventListener("click", async () => {
			yes.disabled = no.disabled = true;
			try {
				await UVStore.deleteSite(site.id);
			} catch (err) {
				ask.textContent = "Couldn't remove it. Try again";
				yes.disabled = no.disabled = false;
				return;
			}
			await render();
		});

		item.append(link, remove, confirm);
		return item;
	}

	async function render() {
		if (!section || !SAVED_SITES_ENABLED) return;
		let sites = [];
		let total = 0;
		try {
			sites = await UVStore.listSites();
			total = sites.length ? await UVStore.totalSize() : 0;
		} catch (err) {}
		list.replaceChildren(...sites.map(row));
		empty.hidden = sites.length > 0;
		usage.hidden = sites.length === 0;
		usage.textContent = sites.length ? `${formatBytes(total)} stored` : "";
		section.hidden = false;
	}

	window.renderSavedSites = render;
})();
