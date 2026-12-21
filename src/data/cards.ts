// 卡片墙数据 —— /projects /share 两个页面的内容都在这里编辑。
// 加一张卡 = 在对应数组里加一个对象。字段说明见下方 CardItem。

export interface CardItem {
	title: string; // 卡片标题
	desc: string; // 一句话描述
	tags: string[]; // 标签（胶囊），可留空数组 []
	url?: string; // 可选：点击跳转的链接，不填则卡片不可点
	badge?: string; // 可选：右下角小徽章，如 "本站" "进行中" "2 PR"
	badgeColor?: "green" | "amber" | "blue" | "teal"; // 徽章配色：green=已完成/合并，amber=进行中，blue=信息/Issue，默认 teal
	category?: string; // 仅 /share 用：所属分类，要和页面 tabs 里的某一项一致
	image?: string; // 可选：卡片顶部封面图（public 下的路径，如 "/images/cover.jpg"）
	imageFit?: "cover" | "contain"; // 封面填充方式：截图用 cover（默认），logo 用 contain
	imageBg?: string; // contain 模式下封面区背景（深色 logo 配浅底，亮色 logo 配深底）
}

// ===== 项目 =====
export const projects: CardItem[] = [
	{
		title: "短链接系统",
		desc: "自建短链生成与跳转服务，已对外提供。",
		tags: ["Java", "Spring"],
		url: "https://link.puregxl.site",
		badge: "在线",
	},
	{
		title: "puregxl.site 博客",
		desc: "你正在看的这个站，基于 Astro 的静态博客。",
		tags: ["Astro", "Fuwari"],
		url: "https://github.com/gaoxiaolei-s59/puregxl.site",
		badge: "本站",
	},
	{
		title: "RAG 知识问答",
		desc: "检索增强生成（RAG）的问答系统实践。",
		tags: ["Java", "LLM"],
		badge: "进行中",
	},
	{
		title: "JobBright",
		desc: "求职方向的个人项目，1.0 预览版。",
		tags: ["项目", "求职"],
		url: "https://github.com/gaoxiaolei-s59/JobBright",
		badge: "预览",
	},
];

// ===== 分享 ===== （占位，替换成你收藏的资源）
// category 要和 share 页面的 tabs（见 src/pages/share.astro）对应
export const shares: CardItem[] = [
	{
		title: "Redis 设计与实现",
		desc: "深入 Redis 数据结构与底层实现原理。",
		tags: ["Redis", "原理"],
		badge: "书籍",
		category: "书籍",
	},
	{
		title: "Java 虚拟机的最佳实践",
		desc: "JVM 内存模型、GC 与性能调优。",
		tags: ["JVM", "Java"],
		badge: "书籍",
		category: "书籍",
	},
	{
		title: "Java 并发编程之美",
		desc: "并发原理、JUC 与实战。",
		tags: ["Java", "并发"],
		badge: "书籍",
		category: "书籍",
	},
	{
		title: "流畅的 Redis",
		desc: "Redis 实战与进阶技巧。",
		tags: ["Redis", "进阶"],
		badge: "书籍",
		category: "书籍",
	},
	{
		title: "技术笔记合集",
		desc: "平时整理的学习笔记与文档（占位）。",
		tags: ["笔记"],
		category: "文章",
	},
	{
		title: "收藏的好文",
		desc: "值得反复读的文章（占位，待补充）。",
		tags: ["阅读"],
		category: "文章",
	},
	{
		title: "常用工具",
		desc: "顺手的在线工具（占位）。",
		tags: ["效率"],
		category: "工具",
	},
	{
		title: "友情链接",
		desc: "朋友们的小站（占位）。",
		tags: ["友链"],
		category: "网站",
	},
];
