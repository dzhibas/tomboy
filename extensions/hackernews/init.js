// Hacker News for tomboy: the front page (or newest, Show HN, Ask HN) as a list, with the
// picked story's details beside it. One request to the Algolia HN API, cached five minutes.
const api = require("@tomboy/api");
const ui = require("@tomboy/ui");

const FRESH = 5 * 60;
const ITEM = "https://news.ycombinator.com/item?id=";

function feedUrl(feed) {
	if (feed === "newest") {
		return "https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=50";
	}
	return `https://hn.algolia.com/api/v1/search?tags=${feed}&hitsPerPage=50`;
}

function site(url) {
	if (!url) return "news.ycombinator.com";
	const m = /^https?:\/\/([^/:?#]+)/.exec(url);
	return (m ? m[1] : url).replace(/^www\./, "");
}

// Ask HN text arrives as HTML.
function plain(html) {
	return html
		.replace(/<p>/g, "\n\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&#x2F;/g, "/")
		.replace(/&#x27;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&gt;/g, ">")
		.replace(/&lt;/g, "<")
		.replace(/&amp;/g, "&");
}

function row(hit, refresh) {
	const comments = ITEM + hit.objectID;
	const link = hit.url || comments;
	const title = hit.title || "(untitled)";
	const points = hit.points ?? 0;
	const count = hit.num_comments ?? 0;
	const age = api.time.ago(hit.created_at_i ?? api.time.now());
	let detail = `## ${title}\n\n**${points}** points · **${count}** comments · ${age} ago · by ${hit.author || "?"}\n\n[${site(hit.url)}](${link})`;
	if (hit.story_text) detail += "\n\n" + plain(hit.story_text);
	return {
		id: hit.objectID,
		title,
		subtitle: site(hit.url),
		accessories: [`▲ ${points}`, `💬 ${count}`, age],
		detail,
		actions: [
			ui.open(link, "Open Story"),
			ui.open(comments, "Open Comments"),
			ui.copy(link, "Copy Link"),
			ui.copy(`[${title}](${link})`, "Copy as Markdown"),
			refresh,
		],
	};
}

async function fetchFeed(feed) {
	const res = await api.http.get(feedUrl(feed));
	if (res.status !== 200) throw new Error(`Hacker News returned HTTP ${res.status}`);
	api.cache.set("feed:" + feed, res.body);
	return res.body;
}

// The stories in `body` (an API response, or null while there is none) as a list.
function list(feed, body, loading, note) {
	const refresh = ui.run("Refresh", () => {
		ui.update(list(feed, body, true));
		load(feed, body);
	});
	let hits = [];
	try {
		hits = JSON.parse(body ?? "{}").hits ?? [];
	} catch (_) {}
	return ui.list({
		title: feed === "front_page" ? "Hacker News" : `Hacker News · ${feed}`,
		items: hits.map((hit) => row(hit, refresh)),
		loading,
		emptyText: note ?? "No stories",
		searchPlaceholder: "Filter stories…",
	});
}

// Fetches the feed after the current view is up, then replaces the list with it.
function load(feed, previous) {
	task.defer(async () => {
		try {
			ui.update(list(feed, await fetchFeed(feed), false));
		} catch (e) {
			const message = `Couldn't load Hacker News: ${e instanceof Error ? e.message : e}`;
			ui.update(list(feed, previous, false, message));
			ui.toast(message);
		}
	});
}

module.exports = {
	"front-page"(ctx) {
		const feed = String(ctx.preferences.feed ?? "front_page");
		const fresh = api.cache.get("feed:" + feed, FRESH);
		if (fresh) return list(feed, fresh, false);
		// Show what we had (any age) while the new list loads.
		const stale = api.cache.get("feed:" + feed);
		load(feed, stale);
		return list(feed, stale, true);
	},
};
