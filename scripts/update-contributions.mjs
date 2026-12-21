import assert from "node:assert/strict";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { load } from "cheerio/slim";
import { collect } from "./sync-github.mjs";

const states = { merged: "已合并", open: "进行中", closed: "已关闭" };
const timeFormat = new Intl.DateTimeFormat("zh-CN", {
	timeZone: "Asia/Shanghai",
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

// Read the allowlist from the current deployment, so a later Astro build can
// change projects, scoped styles and assets without a second server config.
export async function update(html, fetchPulls = collect) {
	const $ = load(html, {
		withStartIndices: true,
		withEndIndices: true,
		lowerCaseAttributeNames: false,
		lowerCaseTags: false,
		encodeEntities: "utf8",
	});
	const section = $("section.contributions[data-author]");
	assert.equal(section.length, 1, "找不到开源贡献页");
	const { startIndex, endIndex } = section[0];
	const author = section.attr("data-author");
	const items = section.find("li[data-repo]");
	assert.ok(
		author && items.length && items.length === section.find("li").length,
	);
	const projects = [];
	const previous = [];
	for (const item of items) {
		const repo = $(item).attr("data-repo");
		const featured = Number($(item).attr("data-featured"));
		assert.ok(
			/^[\w.-]+\/[\w.-]+$/.test(repo) &&
				Number.isSafeInteger(featured) &&
				featured > 0,
		);
		projects.push({ repo, featured });
		for (const link of $(item).find(".pulls a")) {
			const href = $(link).attr("href");
			const number = Number(href.split("/").pop());
			assert.equal(href, `https://github.com/${repo}/pull/${number}`);
			previous.push({ repo, number });
		}
	}
	const pulls = await fetchPulls({ author, projects }, previous);
	assert.ok(pulls.length >= previous.length && pulls.length > 0);
	const now = new Date();
	assert.equal(section.find("header p").length, 1);
	assert.equal(section.find("time").length, 1);
	section
		.find("header p")
		.text(`参与 ${projects.length} 个开源项目，提交 ${pulls.length} 个 PR`);
	section
		.find("time")
		.attr("datetime", now.toISOString())
		.text(`同步于 ${timeFormat.format(now)}（北京时间）`);

	// Clone the actual Astro elements to retain scoped CSS attributes and SVG references.
	const count = section.find(".counts > span").first().clone();
	const row = section.find(".pulls > a").first().clone();
	const number = row.find("b").clone();
	assert.ok(count.length && row.length && number.length);
	const icons = {};
	for (const key of Object.keys(states)) {
		const filter = section.find(`fieldset label.${key}`);
		assert.equal(filter.find("span").length, 1);
		filter.find("span").text(pulls.filter((p) => p.state === key).length);
		icons[key] = filter.find("svg").clone();
		const viewBox = icons[key].find("symbol").attr("viewBox");
		if (viewBox) icons[key].attr("viewBox", viewBox);
		icons[key].find("symbol").remove();
		assert.equal(icons[key].find("use").length, 1);
	}
	for (const item of items) {
		const project = $(item);
		const repo = project.attr("data-repo");
		const records = pulls.filter((p) => p.repo === repo);
		assert.ok(records.length);
		const counts = project.find(".counts").empty();
		const list = project.find(".pulls").empty();
		assert.ok(counts.length === 1 && list.length === 1);
		const keys = Object.keys(states).filter((key) =>
			records.some((p) => p.state === key),
		);
		project.attr("data-status", keys.join(" "));
		for (const key of keys) {
			const n = records.filter((p) => p.state === key).length;
			counts.append(
				count
					.clone()
					.attr("class", key)
					.text(`${n} ${states[key]}`)
					.prepend(icons[key].clone()),
			);
		}
		for (const pr of records) {
			const link = row
				.clone()
				.attr("data-status", pr.state)
				.attr("href", `https://github.com/${repo}/pull/${pr.number}`);
			link
				.children("span")
				.first()
				.attr("class", pr.state)
				.text(states[pr.state])
				.prepend(icons[pr.state].clone());
			link
				.find(".subject")
				.text(` ${pr.title}`)
				.prepend(number.clone().text(`#${pr.number}`));
			list.append(link);
		}
	}
	assert.equal(section.find(".pulls > a").length, pulls.length);
	return html.slice(0, startIndex) + $.html(section) + html.slice(endIndex + 1);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const file = process.argv[2];
	const html = readFileSync(file, "utf8");
	const next = await update(html);
	const temp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, next, { flag: "wx", mode: 0o644 });
		assert.ok(
			readFileSync(file, "utf8") === html,
			"同步期间发生发布，放弃写入",
		);
		renameSync(temp, file);
		console.log("已更新开源贡献页", file);
	} finally {
		rmSync(temp, { force: true });
	}
}
