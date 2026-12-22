import { h } from "hastscript";
import { toString as text } from "mdast-util-to-string";
import { visit } from "unist-util-visit";

// Keep a real table for readers and search. Narrow layouts can repeat column
// labels alongside the values without running client-side JavaScript.
export function rehypeArticleTables() {
	return (tree, file) => {
		if (!file.path?.replaceAll("\\", "/").includes("/content/posts/")) return;

		visit(
			tree,
			{ type: "element", tagName: "table" },
			(table, index, parent) => {
				const head = table.children.find((el) => el.tagName === "thead");
				const body = table.children.find((el) => el.tagName === "tbody");
				const headers = head?.children
					.find((el) => el.tagName === "tr")
					?.children.filter((el) => el.tagName === "th");
				if (!headers?.length || !body) return;

				const labels = headers.map((th) => {
					th.properties.scope = "col";
					return text(th).trim();
				});
				const stack = labels.length <= 3;
				for (const row of body.children.filter((el) => el.tagName === "tr")) {
					const cells = row.children.filter((el) => el.tagName === "td");
					if (stack) {
						cells.forEach((cell, i) => {
							cell.properties.dataLabel = labels[i];
							// Let short clauses move together, without splitting inline markup.
							const [value] = cell.children;
							if (cell.children.length !== 1 || value.type !== "text") return;
							const clauses = value.value.split(/(?<=[，；])/u);
							if (
								clauses.length > 1 &&
								clauses.every((part) => part.length <= 18)
							) {
								cell.children = clauses.map((part) => h("span.clause", part));
							}
						});
					}

					// In identifier/description pairs, use the line break as separator.
					const first = cells[0];
					const [name, description] = first?.children ?? [];
					if (
						name?.tagName === "code" &&
						description?.type === "text" &&
						first.children.length === 2 &&
						/^，.+/.test(description.value)
					) {
						first.properties.className = ["term-description"];
						description.value = ` ${description.value.slice(1)}`;
					}
				}

				parent.children[index] = h(
					"div",
					{
						class: stack ? "article-table compact" : "article-table wide",
						...(stack
							? {}
							: { tabIndex: 0, role: "region", ariaLabel: labels.join("、") }),
					},
					table,
				);
				return "skip";
			},
		);
	};
}
