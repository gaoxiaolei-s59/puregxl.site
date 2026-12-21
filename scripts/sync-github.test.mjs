import assert from "node:assert/strict";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { collect, isDue, sync } from "./sync-github.mjs";

const config = {
	author: "alice",
	projects: [{ repo: "org/project", featured: 1 }],
};
const item = (number, state = "open", merged_at = null) => ({
	user: { login: "alice" },
	number,
	title: `fix #${number}`,
	state,
	html_url: `https://github.com/org/project/pull/${number}`,
	pull_request: { merged_at },
});
const page = (items) => ({
	items,
	total_count: items.length,
	incomplete_results: false,
});

test("limits records to configured repos, separates merged and closed, ignores duplicates", async () => {
	const result = await collect(config, [], async () =>
		page([
			item(1),
			item(2, "closed"),
			item(3, "closed", "2026-04-01T00:00:00Z"),
			item(2, "closed"),
			{ ...item(4), html_url: "https://github.com/org/other/pull/4" },
		]),
	);
	assert.deepEqual(
		result.map((p) => [p.number, p.state]),
		[
			[3, "merged"],
			[2, "closed"],
			[1, "open"],
		],
	);
});

test("recovers missing featured and previously seen PRs from their individual endpoints", async () => {
	const paths = [];
	const result = await collect(
		config,
		[{ repo: "org/project", number: 8 }],
		async (path) => {
			if (path.startsWith("/search/")) return page([]);
			paths.push(path);
			return {
				...item(Number(path.split("/").pop())),
				pull_request: undefined,
				merged_at: null,
			};
		},
	);
	assert.deepEqual(paths.sort(), [
		"/repos/org/project/pulls/1",
		"/repos/org/project/pulls/8",
	]);
	assert.equal(result.length, 2);
});

test("refuses partial, over-limit, wrong-author or malformed data", async () => {
	for (const response of [
		{ ...page([item(1)]), incomplete_results: true },
		{ ...page([item(1)]), total_count: 1001 },
		page([{ ...item(1), user: { login: "bob" } }]),
		page([{ ...item(1, "closed"), pull_request: {} }]),
	])
		await assert.rejects(collect(config, [], async () => response));
	await assert.rejects(
		collect(config, [], async () => {
			throw Error("network");
		}),
	);
});

test("follows pagination and detects missing results", async () => {
	const items = Array.from({ length: 101 }, (_, i) => item(i + 1));
	const search = (path) => ({
		...page(items),
		items: path.includes("page=2") ? items.slice(100) : items.slice(0, 100),
	});
	assert.equal((await collect(config, [], search)).length, 101);
	await assert.rejects(
		collect(config, [], () => ({ ...page(items), items: [] })),
	);
});

test("daily refresh becomes due at 08:15 Beijing time", () => {
	const then = "2026-06-10T02:15:00Z";
	assert.equal(isDue(then, Date.parse("2026-06-11T00:14:59Z")), false);
	assert.equal(isDue(then, Date.parse("2026-06-11T00:15:00Z")), true);
});

function snapshotFile(t) {
	const dir = mkdtempSync(join(tmpdir(), "github-prs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "snapshot.json");
}

test("automatic and manual failures leave the last successful snapshot untouched", async (t) => {
	const path = snapshotFile(t);
	const offline = () => {
		throw Error("offline");
	};
	await assert.rejects(sync(config, path, true, offline), /offline/);
	const old = JSON.stringify({
		author: config.author,
		syncedAt: "2020-01-01T00:00:00Z",
		pulls: await collect(config, [], () => page([item(1), item(2)])),
	});
	writeFileSync(path, old);
	await sync(config, path, true, offline);
	assert.equal(readFileSync(path, "utf8"), old);
	await assert.rejects(sync(config, path, false, offline), /offline/);
	assert.equal(readFileSync(path, "utf8"), old);
});

test("automatic refresh reuses a fresh snapshot and forced sync replaces it", async (t) => {
	const path = snapshotFile(t);
	let calls = 0;
	const get = () => page([item(1, ++calls === 1 ? "open" : "closed")]);
	await sync(config, path, true, get);
	await sync(config, path, true, get);
	assert.equal(calls, 1);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pulls[0].state, "open");
	await sync(config, path, false, get);
	assert.equal(calls, 2);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).pulls[0].state, "closed");
	assert.deepEqual(readdirSync(dirname(path)), ["snapshot.json"]);
});
