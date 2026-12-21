import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { load } from "cheerio/slim";
import { update } from "./update-contributions.mjs";

const html = readFileSync("dist/open-source/index.html", "utf8");
const config = JSON.parse(readFileSync("src/data/github-projects.json"));
const { pulls } = JSON.parse(readFileSync("src/data/github-prs.json"));
const repo = config.projects[0].repo;

test("render a new PR, a merge and a close without modifying other page sections", async () => {
	const title = '<img src=x onerror="alert(1)"> & $&';
	const more = [
		{ repo, number: 98765001, title, state: "closed" },
		{ repo, number: 98765002, title: "New", state: "open" },
	];
	const all = [
		...more,
		...pulls.map((p) => (p.repo === repo ? { ...p, state: "merged" } : p)),
	];
	const once = await update(html, async (cfg, previous) => {
		assert.equal(cfg.author, config.author);
		assert.deepEqual(
			cfg.projects,
			config.projects.map(({ repo, featured }) => ({ repo, featured })),
		);
		assert.equal(previous.length, pulls.length);
		return all;
	});
	const twice = await update(once, async (_, previous) => {
		assert.equal(previous.length, all.length);
		return all;
	});
	for (const page of [once, twice]) {
		const $ = load(page);
		const section = $(".contributions");
		assert.ok(
			page.startsWith(
				html.slice(0, html.indexOf('<section class="contributions')),
			),
		);
		assert.ok(
			page.endsWith(
				html.slice(
					html.indexOf(
						"</section>",
						html.indexOf('<section class="contributions'),
					) + 10,
				),
			),
		);
		assert.equal(section.find(".pulls a").length, all.length);
		assert.equal(section.find(".pulls img").length, 0);
		const project = section.find("li").first();
		assert.equal(project.attr("data-status"), "merged open closed");
		assert.equal(project.find(".counts span").length, 3);
		assert.equal(project.find(".subject").first().text(), `#98765001 ${title}`);
		for (const key of ["merged", "open", "closed"]) {
			assert.equal(
				+section.find(`label.${key} span`).text(),
				all.filter((p) => p.state === key).length,
			);
			assert.equal(
				section.find(`.pulls a[data-status="${key}"]`).length,
				all.filter((p) => p.state === key).length,
			);
		}
	}
});
test("reject an incompatible page or empty result", async () => {
	await assert.rejects(update("<h1>404</h1>", async () => []));
	await assert.rejects(update(html, async () => []));
});
