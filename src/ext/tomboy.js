// tomboy's side of every extension VM, evaluated once before the extension's own module.
// It builds `@tomboy/ui` and `@tomboy/api` around the host functions Rust passes in, turns
// the views an extension returns into plain data (functions become callback ids), and runs
// commands and actions so they may be `async` and `await api.http.get(...)`.
(function (host, preferences, runSignal, actionSignal) {
	"use strict";
	const emit = host.emit;

	// Callbacks the views handed to tomboy, by id: `ui.run`, `ui.push`, a list's `onSearch`.
	const callbacks = new Map();
	let nextId = 0;
	let module = {};

	function remember(kind, fn) {
		nextId += 1;
		callbacks.set(nextId, { kind, fn });
		return nextId;
	}

	function str(v) {
		return v === undefined || v === null ? null : String(v);
	}

	function message(e) {
		return e instanceof Error ? e.message : String(e);
	}

	function action(a) {
		if (a === null || typeof a !== "object") {
			throw new Error("an action must come from ui.open, ui.copy, ui.push or ui.run");
		}
		switch (a.kind) {
			case "open":
				return { kind: "open", title: str(a.title) ?? "Open", url: String(a.url) };
			case "copy":
				return { kind: "copy", title: str(a.title) ?? "Copy", text: String(a.text) };
			case "push":
			case "run":
				return { kind: "callback", title: str(a.title) ?? "Open", id: remember(a.kind, a.fn) };
		}
		throw new Error(`unknown action kind ${a.kind}`);
	}

	// Lists from arrays; `null`/`undefined`/`false` entries are skipped so
	// `[cond && ui.copy(...)]` works.
	function each(list, f) {
		const out = [];
		for (const x of list ?? []) {
			if (x !== null && x !== undefined && x !== false) out.push(f(x));
		}
		return out;
	}

	// A view as plain data, the shape `src/ext/view.rs` decodes.
	function serialize(view) {
		if (view === null || typeof view !== "object" || (view.type !== "list" && view.type !== "detail")) {
			throw new Error("a command must return ui.list({...}), ui.detail({...}) or nothing");
		}
		if (view.type === "detail") {
			return {
				type: "detail",
				title: str(view.title),
				markdown: String(view.markdown ?? ""),
				actions: each(view.actions, action),
			};
		}
		const items = [];
		(view.items ?? []).forEach((item, i) => {
			items.push({
				id: str(item.id) ?? String(i + 1),
				title: String(item.title ?? ""),
				subtitle: str(item.subtitle),
				icon: str(item.icon),
				accessories: each(item.accessories, String),
				keywords: each(item.keywords, String),
				detail: str(item.detail),
				actions: each(item.actions, action),
			});
		});
		const search = typeof view.onSearch === "function" ? remember("search", view.onSearch) : null;
		return {
			type: "list",
			title: str(view.title),
			items,
			loading: view.loading === true,
			emptyText: str(view.emptyText),
			searchPlaceholder: str(view.searchPlaceholder),
			filtering: view.filtering !== false && search === null,
			search,
		};
	}

	const ui = {
		list(spec) {
			return { ...(spec ?? {}), type: "list" };
		},
		detail(spec) {
			return { ...(spec ?? {}), type: "detail" };
		},
		open(url, title) {
			return { kind: "open", url, title };
		},
		copy(text, title) {
			return { kind: "copy", text, title };
		},
		// An action that opens the view `build()` returns on top of the current one (Esc goes back).
		push(build, title) {
			if (typeof build !== "function") throw new Error("ui.push needs a function that returns a view");
			return { kind: "push", fn: build, title };
		},
		// An action that calls `fn()`; it may await, show a toast, update the view or close tomboy.
		run(title, fn) {
			if (typeof fn !== "function") throw new Error("ui.run needs a function");
			return { kind: "run", fn, title };
		},
		// Replaces the view on screen, e.g. a loading list with the loaded one.
		update(view) {
			emit("view", serialize(view));
		},
		toast(text) {
			emit("toast", String(text));
		},
		close() {
			emit("close");
		},
	};

	const api = {
		http: Object.freeze({
			// `{ status, body }`. Rejects when the host isn't in the manifest's `[permissions] net`,
			// the URL isn't https, or there was no response.
			async get(url, options) {
				const res = await host.httpGet(String(url), options?.headers ?? {});
				if (res === null || res === undefined) throw new Error("api.http.get: no response");
				if (res.error) throw new Error(`api.http.get ${url}: ${res.error}`);
				return res;
			},
		}),
		json: Object.freeze({ decode: (s) => JSON.parse(s), encode: (v) => JSON.stringify(v) }),
		storage: Object.freeze({ get: host.storageGet, set: host.storageSet, remove: host.storageRemove }),
		cache: Object.freeze({ get: host.cacheGet, set: host.cacheSet }),
		time: Object.freeze({ now: host.timeNow, ago: host.timeAgo }),
		preferences: Object.freeze(preferences ?? {}),
		log(...args) {
			console.log(...args);
		},
	};

	function send(result, as) {
		if (result === null || result === undefined || !as) return;
		try {
			emit(as, serialize(result));
		} catch (e) {
			emit("error", message(e));
		}
	}

	// Runs `fn(...args)` and sends what it returns (or resolves to): a view (`as` = "view" or
	// "push") or nothing, then "done". A synchronous result is sent before this returns.
	function invoke(fn, as, ...args) {
		let result;
		try {
			result = fn(...args);
		} catch (e) {
			emit("error", message(e));
			emit("done");
			return;
		}
		if (result !== null && typeof result === "object" && typeof result.then === "function") {
			result.then(
				(v) => {
					send(v, as);
					emit("done");
				},
				(e) => {
					emit("error", message(e));
					emit("done");
				},
			);
		} else {
			send(result, as);
			emit("done");
		}
	}

	runSignal.Connect((command, ctx) => {
		const fn = module[command];
		if (typeof fn !== "function") {
			emit("error", `the extension exports no function for command "${command}"`);
			emit("done");
			return;
		}
		invoke(fn, "view", { ...(ctx ?? {}), preferences: api.preferences });
	});

	actionSignal.Connect((id, arg) => {
		const cb = callbacks.get(id);
		if (!cb) {
			emit("done");
		} else if (cb.kind === "push") {
			invoke(cb.fn, "push");
		} else if (cb.kind === "search") {
			invoke(cb.fn, "view", arg ?? "");
		} else {
			invoke(cb.fn, null);
		}
	});

	return {
		ui: Object.freeze(ui),
		api: Object.freeze(api),
		attach(m) {
			module = m !== null && typeof m === "object" ? m : {};
		},
	};
})
