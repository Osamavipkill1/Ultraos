"use strict";

const stockSW = "/sw.js";

const swAllowedHostnames = ["localhost", "127.0.0.1"];

async function registerSW() {
	if (!navigator.serviceWorker) {
		if (
			location.protocol !== "https:" &&
			!swAllowedHostnames.includes(location.hostname)
		)
			throw new Error("Service workers cannot be registered without https.");

		throw new Error("Your browser doesn't support service workers.");
	}

	for (const old of await navigator.serviceWorker.getRegistrations())
		if (new URL(old.scope).pathname === "/uv/") await old.unregister();

	const registration = await navigator.serviceWorker.register(stockSW, {
		scope: "/",
		updateViaCache: "none",
	});

	await Promise.race([
		navigator.serviceWorker.ready,
		new Promise((_, reject) =>
			setTimeout(
				() => reject(new Error("The service worker took too long to start.")),
				15000
			)
		),
	]);

	registration.update().catch(() => {});
	return registration;
}

function copyOnClick(node) {
	node.style.cursor = "pointer";
	node.addEventListener("click", () => {
		const range = document.createRange();
		range.selectNodeContents(node);
		const selection = getSelection();
		selection.removeAllRanges();
		selection.addRange(range);
		try {
			document.execCommand("copy");
		} catch (err) {}
	});
}

function showInsecureHelp(error, errorCode) {
	const code = (text) => {
		const node = document.createElement("code");
		node.textContent = text;
		node.dir = "ltr";
		node.style.cssText =
			"display:inline-block;unicode-bidi:isolate;padding:1px 6px;border-radius:4px;" +
			"background:rgba(255,255,255,.1);color:#fff;font-family:'Courier New',Courier,monospace;" +
			"font-size:13px;white-space:normal;word-break:break-all;user-select:all;";
		copyOnClick(node);
		return node;
	};
	const line = (...parts) => {
		const node = document.createElement("div");
		node.style.margin = "4px 0";
		node.append(...parts);
		return node;
	};
	error.dir = "rtl";
	error.style.textAlign = "right";

	error.style.width = "min(560px, calc(100vw - 32px))";
	error.style.maxWidth = "100%";
	error.style.boxSizing = "border-box";
	error.replaceChildren(
		line("الجهاز مش متعرف، علشان تعرفوا اعمل الخطوط ديه:"),
		line(
			"افتح:  ",
			code("chrome://flags/#unsafely-treat-insecure-origin-as-secure")
		),
		line("فعل ", code("Insecure origins treated as secure")),
		line("و أضف ", code(location.origin)),
		line("اقفل و افتح جوجل كروم و جرب تاني")
	);
	errorCode.textContent = "";
}

function showRegisterError(err, error, errorCode) {
	if (
		!window.isSecureContext ||
		/without https/i.test(String(err && err.message))
	) {
		showInsecureHelp(error, errorCode);
	} else {
		error.textContent = "Failed to register service worker.";
		errorCode.textContent = err.toString();
	}
}
