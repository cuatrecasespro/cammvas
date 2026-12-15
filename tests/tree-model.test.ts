import { describe, expect, it } from "vitest";
import { LayoutEngine } from "../src/mindmap/layout-engine";
import type { Canvas, CanvasEdge, CanvasNode } from "../src/types/canvas-internal";
import { buildForest, findTreeForNode, getDescendants, getNodeTitle } from "../src/mindmap/tree-model";

function node(id: string, x: number, y: number): CanvasNode {
	return { id, x, y, width: 100, height: 50 } as CanvasNode;
}

function canvas(nodes: CanvasNode[], pairs: Array<[CanvasNode, CanvasNode]>, groupIds: string[] = [], collapsed: string[] = []): Canvas {
	const edges = pairs.map(([from, to], index) => ({
		id: `edge-${index}`,
		from: { node: from, side: "right", end: "none" },
		to: { node: to, side: "left", end: "arrow" },
	})) as CanvasEdge[];

	return {
		nodes: new Map(nodes.map((item) => [item.id, item])),
		edges: new Map(edges.map((edge) => [edge.id, edge])),
		getData: () => ({
			nodes: nodes.map((item) => ({
				id: item.id,
				type: groupIds.includes(item.id) ? "group" : "text",
				x: item.x,
				y: item.y,
				width: item.width,
				height: item.height,
			})),
			edges: [],
			mindmapCollapsed: collapsed,
		}),
	} as unknown as Canvas;
}

describe("buildForest", () => {
	it("builds nested trees and assigns branch directions", () => {
		const root = node("root", 0, 0);
		const left = node("left", -200, 0);
		const right = node("right", 200, 100);
		const grandchild = node("grandchild", -400, 0);
		const forest = buildForest(canvas(
			[root, left, right, grandchild],
			[[root, left], [root, right], [left, grandchild]]
		));

		expect(forest).toHaveLength(1);
		expect(forest[0].children.map((child) => child.canvasNode.id)).toEqual(["left", "right"]);
		expect(findTreeForNode(forest, "left")?.direction).toBe("left");
		expect(findTreeForNode(forest, "right")?.direction).toBe("right");
		expect(findTreeForNode(forest, "grandchild")?.direction).toBe("left");
		expect(getDescendants(forest[0]).map((item) => item.canvasNode.id)).toEqual([
			"left",
			"grandchild",
			"right",
		]);
	});

	it("excludes Canvas groups and sorts larger trees first", () => {
		const largeRoot = node("large-root", 0, 0);
		const child = node("child", 200, 0);
		const smallRoot = node("small-root", 0, 200);
		const group = node("group", -50, -50);
		const forest = buildForest(canvas(
			[smallRoot, group, largeRoot, child],
			[[largeRoot, child]],
			["group"]
		));

		expect(forest.map((root) => root.canvasNode.id)).toEqual(["large-root", "small-root"]);
		expect(findTreeForNode(forest, "group")).toBeNull();
	});

	it("omits collapsed descendants only when requested by the layout", () => {
		const root = node("root", 0, 0);
		const branch = node("branch", 200, 0);
		const hidden = node("hidden", 400, 0);
		const visible = node("visible", 200, 200);
		const source = canvas([root, branch, hidden, visible], [[root, branch], [branch, hidden], [root, visible]], [], ["branch"]);

		expect(findTreeForNode(buildForest(source), "hidden")).not.toBeNull();
		expect(findTreeForNode(buildForest(source, true), "hidden")).toBeNull();
		const visibleBranch = findTreeForNode(buildForest(source, true), "branch");
		expect(visibleBranch?.children).toEqual([]);
	});
});

describe("getNodeTitle", () => {
	it("uses a linked Markdown filename when the runtime node has no text", () => {
		const fileNode = { id: "note", text: "" } as CanvasNode;

		expect(getNodeTitle(fileNode, {
			id: "note",
			type: "file",
			x: 0,
			y: 0,
			width: 100,
			height: 50,
			file: "Projects/Meeting notes.md",
		})).toBe("Meeting notes");
	});
});

describe("LayoutEngine.layoutAffected", () => {
	it("reflows from the affected root and preserves a manually arranged independent tree", () => {
		const root = node("root", 0, 0);
		const child = node("child", 250, 100);
		const leaf = node("leaf", 500, 200);
		const other = node("other", 900, 0);
		const manual = node("manual", 900, 220);
		const board = canvas([root, child, leaf, other, manual], [
			[root, child], [child, leaf], [other, manual],
		]);
		const moved: string[] = [];
		for (const item of board.nodes.values()) {
			item.moveTo = (pos) => {
				moved.push(item.id);
				Object.assign(item, pos);
			};
		}
		board.requestSave = () => undefined;
		board.requestFrame = () => undefined;
		const engine = new LayoutEngine({ animate: false });
		engine.layoutAffected(board, [leaf.id, child.id]);
		expect([child.x, child.y, leaf.x, leaf.y]).toEqual([180, 0, 360, 0]);
		expect([manual.x, manual.y]).toEqual([900, 220]);
		expect(moved).toEqual(["root", "child", "leaf"]);

		engine.layout(board);
		expect([manual.x, manual.y]).toEqual([1080, 0]);
	});
});
