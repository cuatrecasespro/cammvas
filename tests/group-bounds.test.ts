import { describe, expect, it, vi } from "vitest";
import type { Canvas, CanvasNode } from "../src/types/canvas-internal";
import { fitGroupsToContent, registerGeometryChangeHandler } from "../src/canvas/group-bounds";

vi.mock("obsidian", () => ({ Platform: { isMobile: false }, PluginSettingTab: class {} }));
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/settings";

function item(id: string, x: number, y: number, width: number, height: number): CanvasNode {
	const node = { id, x, y, width, height } as CanvasNode;
	node.moveAndResize = (size) => { Object.assign(node, size); };
	return node;
}

const size = (node: CanvasNode): number[] => [node.x, node.y, node.width, node.height];

function setup() {
	const groupA = item("group-a", 0, 0, 500, 400);
	const a = item("a", 100, 100, 100, 50);
	const groupB = item("group-b", 1000, 0, 600, 700);
	const b = item("b", 1100, 100, 100, 50);
	const nodes = [groupA, a, groupB, b];
	const listeners = new Map<string, () => void>();
	const frames: Array<() => void> = [];
	const canvas = {
		nodes: new Map(nodes.map((node) => [node.id, node])),
		getData: () => ({
			nodes: nodes.map((node) => ({ id: node.id, type: node.id.startsWith("group") ? "group" : "text" })),
			edges: [],
		}),
		wrapperEl: {
			addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
			removeEventListener: (type: string) => listeners.delete(type),
			win: {
				requestAnimationFrame: (callback: () => void) => frames.push(callback),
				cancelAnimationFrame: vi.fn(),
			},
		},
	} as unknown as Canvas;
	const gesture = (change: () => void = () => undefined): void => {
		listeners.get("pointerdown")?.();
		change();
		listeners.get("pointerup")?.();
		for (const frame of frames.splice(0)) frame();
	};
	return { canvas, groupA, a, groupB, b, listeners, gesture };
}

const self = (node: CanvasNode): CanvasNode[] => [node];

describe("fitGroupsToContent", () => {
	it("fits every group when no scope is given", () => {
		const { canvas, groupA, groupB } = setup();
		expect(fitGroupsToContent(canvas, self)).toEqual([groupA, groupB]);
		expect(size(groupA)).toEqual([80, 80, 140, 90]);
		expect(fitGroupsToContent(canvas, self)).toEqual([]);
	});

	it("leaves unrelated groups untouched when scoped to a node or a group", () => {
		for (const scope of [{ nodeIds: ["a"] }, { groupIds: ["group-a"] }]) {
			const { canvas, groupA, groupB } = setup();
			expect(fitGroupsToContent(canvas, self, scope)).toEqual([groupA]);
			expect(size(groupB)).toEqual([1000, 0, 600, 700]);
		}
	});

	it("leaves excluded groups untouched", () => {
		const { canvas, groupA } = setup();
		fitGroupsToContent(canvas, self, { nodeIds: ["a"], excludeGroupIds: ["group-a"] });
		expect(size(groupA)).toEqual([0, 0, 500, 400]);
	});
});

describe("registerGeometryChangeHandler", () => {
	it("ignores a plain click", () => {
		const { canvas, gesture } = setup();
		const onChanged = vi.fn();
		registerGeometryChangeHandler(canvas, () => true, onChanged);
		gesture();
		expect(onChanged).not.toHaveBeenCalled();
	});

	it("reports only the nodes that moved or were resized", () => {
		const { canvas, a, groupB, gesture } = setup();
		const onChanged = vi.fn();
		registerGeometryChangeHandler(canvas, () => true, onChanged);
		gesture(() => { a.x += 30; groupB.width += 50; });
		expect(onChanged).toHaveBeenCalledExactlyOnceWith(new Set(["a", "group-b"]));
	});

	it("does nothing when disabled and removes its listeners on cleanup", () => {
		const { canvas, a, gesture, listeners } = setup();
		const onChanged = vi.fn();
		const cleanup = registerGeometryChangeHandler(canvas, () => false, onChanged);
		gesture(() => { a.x += 30; });
		expect(onChanged).not.toHaveBeenCalled();
		cleanup();
		expect(listeners.size).toBe(0);
	});
});

describe("auto-fit groups setting", () => {
	it("is off by default and keeps an explicit choice", () => {
		expect(DEFAULT_SETTINGS.autoFitGroups).toBe(false);
		expect(normalizeSettings({}).autoFitGroups).toBe(false);
		expect(normalizeSettings({ autoFitGroups: true }).autoFitGroups).toBe(true);
	});
});
