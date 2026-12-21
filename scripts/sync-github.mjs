import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const configPath = new URL("../src/data/github-projects.json", import.meta.url);
const snapshotPath = fileURLToPath(
	new URL("../src/data/github-prs.json", import.meta.url),
);

function getPublic(path) {
	// Use the system proxy setup. Never pass API credentials or read .curlrc.
	const body = execFileSync(
		"curl",
		[
			"-q",
			"-fsS",
			"--max-time",
			"20",
			"--retry",
			"1",
			"--retry-max-time",
			"25",
			"-H",
			"Accept: application/vnd.github+json",
			`https://api.github.com${path}`,
		],
		{ encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
	);
	return JSON.parse(body);
}

export function isDue(syncedAt, now = Date.now()) {
	// 08:15 Asia/Shanghai = 00:15 UTC.
	const day = (time) => Math.floor((time - 15 * 60_000) / 86_400_000);
	return day(Date.parse(syncedAt)) !== day(now);
}

export async function collect({ author, projects }, previous, get = getPublic) {
	const repos = new Map(projects.map((p) => [p.repo.toLowerCase(), p.repo]));
	if (!repos.size || repos.size !== projects.length)
		throw Error("项目为空或重复");
	const records = new Map();
	function add(pr, expected) {
		const match =
			/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(
				pr.html_url,
			);
		if (
			!match ||
			pr.user?.login?.toLowerCase() !== author.toLowerCase() ||
			pr.number !== Number(match[2])
		)
			throw Error("PR 作者或链接异常");
		const repo = repos.get(match[1].toLowerCase());
		const key = `${repo}#${pr.number}`;
		if (expected && expected !== key)
			throw Error(`补查的 PR 不匹配 ${expected}`);
		if (!repo) return;
		const merged = (pr.pull_request ?? pr).merged_at;
		if (
			!["open", "closed"].includes(pr.state) ||
			!pr.title?.trim() ||
			(merged !== null &&
				(!Number.isFinite(Date.parse(merged)) || pr.state !== "closed"))
		) {
			throw Error(`PR 状态不完整 ${key}`);
		}
		records.set(key, {
			repo,
			number: pr.number,
			title: pr.title.trim(),
			state: merged ? "merged" : pr.state,
		});
	}

	const query = new URLSearchParams({
		q: `author:${author} is:pr is:public`,
		per_page: "100",
	});
	let total;
	for (let n = 1; ; n++) {
		const result = await get(`/search/issues?${query}&page=${n}`);
		total ??= result.total_count;
		if (
			result.incomplete_results !== false ||
			!Number.isSafeInteger(total) ||
			total < 0 ||
			total > 1000 ||
			total !== result.total_count ||
			!Array.isArray(result.items) ||
			result.items.length !== Math.min(100, total - (n - 1) * 100)
		) {
			throw Error("GitHub 搜索结果不完整或超过 1000 条，保留原数据");
		}
		for (const pr of result.items) add(pr);
		if (n * 100 >= total) break;
	}

	// Archived repositories can disappear from search. Check missing known PRs individually.
	const featured = projects.map((p) => ({ repo: p.repo, number: p.featured }));
	for (const { repo, number } of [...featured, ...previous]) {
		const key = `${repo}#${number}`;
		if (records.has(key) || !repos.has(repo.toLowerCase())) continue;
		if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(number))
			throw Error("无效 PR 编号");
		add(await get(`/repos/${repo}/pulls/${number}`), key);
	}
	return [...records.values()].sort(
		(a, b) => a.repo.localeCompare(b.repo) || b.number - a.number,
	);
}

export async function sync(config, path, ifDue, get = getPublic) {
	let previous;
	try {
		previous = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const cached =
		previous?.author === config.author && previous.pulls?.length
			? previous.pulls
			: [];
	const usable =
		cached.length &&
		config.projects.every((p) =>
			cached.some((pr) => pr.repo === p.repo && pr.number === p.featured),
		);
	if (ifDue && usable && !isDue(previous.syncedAt)) return;

	let pulls;
	try {
		pulls = await collect(config, cached, get);
	} catch (error) {
		if (!ifDue || !usable) throw error;
		console.warn(
			`GitHub 同步失败，沿用 ${previous.syncedAt} 的数据。`,
			error.message,
		);
		return;
	}
	const data = {
		author: config.author,
		syncedAt: new Date().toISOString(),
		pulls,
	};
	const temp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(data, null, "\t")}\n`);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
	console.log(
		"GitHub 已同步",
		config.projects.length,
		"个项目，",
		pulls.length,
		"个 PR",
	);
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	try {
		await sync(
			JSON.parse(readFileSync(configPath, "utf8")),
			snapshotPath,
			process.argv.includes("--if-due"),
		);
	} catch (error) {
		console.error("GitHub 同步失败，未替换原数据。", error.message);
		process.exitCode = 1;
	}
}
