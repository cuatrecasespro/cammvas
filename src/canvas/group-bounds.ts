import type { Canvas, CanvasNode } from "../types/canvas-internal";
import { getGroupIds } from "../mindmap/tree-model";

const PADDING = 20;

export interface GroupFitScope {
	/** Only fit these groups. */
	groupIds?: Iterable<string>;
	/** Only fit groups whose content includes at least one of these nodes. */
	nodeIds?: Iterable<string>;
	/** Never fit these groups, e.g. because the user just moved or resized them. */
	excludeGroupIds?: Iterable<string>;
}

/**
 * Fit groups around their contained subtrees and return the groups that changed.
 * A node belongs to a group when its center is inside the group's current bounds.
 */
export function fitGroupsToContent(
	canvas: Canvas,
	collectSubtree: (node: CanvasNode) => CanvasNode[],
	scope: GroupFitScope = {}
): CanvasNode[] {
	const groupIds = getGroupIds(canvas);
	const onlyGroups = scope.groupIds ? new Set(scope.groupIds) : null;
	const onlyNodes = scope.nodeIds ? new Set(scope.nodeIds) : null;
	const excluded = new Set(scope.excludeGroupIds ?? []);
	const changed: CanvasNode[] = [];

	for (const groupId of groupIds) {
		if (excluded.has(groupId) || (onlyGroups && !onlyGroups.has(groupId))) continue;
		const group = canvas.nodes.get(groupId);
		if (!group) continue;

		const contained = new Set<CanvasNode>();
		for (const node of canvas.nodes.values()) {
			if (groupIds.has(node.id)) continue;
			const cx = node.x + node.width / 2;
			const cy = node.y + node.height / 2;
			if (
				cx >= group.x && cx <= group.x + group.width
				&& cy >= group.y && cy <= group.y + group.height
			) {
				for (const item of collectSubtree(node)) contained.add(item);
			}
		}
		if (contained.size === 0) continue;
		if (onlyNodes && !Array.from(contained).some((node) => onlyNodes.has(node.id))) continue;

		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const node of contained) {
			minX = Math.min(minX, node.x);
			minY = Math.min(minY, node.y);
			maxX = Math.max(maxX, node.x + node.width);
			maxY = Math.max(maxY, node.y + node.height);
		}

		const x = minX - PADDING;
		const y = minY - PADDING;
		const width = maxX - minX + PADDING * 2;
		const height = maxY - minY + PADDING * 2;
		if (x === group.x && y === group.y && width === group.width && height === group.height) continue;

		group.nodeEl?.addClass("mindmap-group-animating");
		group.moveAndResize({ x, y, width, height });
		changed.push(group);
	}

	return changed;
}

/**
 * Report which nodes a pointer gesture moved or resized.
 * A plain click changes no geometry, so it never calls `onChanged`.
 */
export function registerGeometryChangeHandler(
	canvas: Canvas,
	isEnabled: () => boolean,
	onChanged: (changedIds: ReadonlySet<string>) => void
): () => void {
	const wrapper = canvas.wrapperEl;
	const win = wrapper.win;
	let before: Map<string, string> | null = null;
	let settleRaf = 0;

	const geometry = (node: CanvasNode): string =>
		[node.x, node.y, node.width, node.height].join(",");

	const onPointerDown = (): void => {
		before = isEnabled()
			? new Map(Array.from(canvas.nodes.values(), (node) => [node.id, geometry(node)]))
			: null;
	};

	const onPointerUp = (): void => {
		const snapshot = before;
		before = null;
		if (!snapshot) return;
		if (settleRaf) win.cancelAnimationFrame(settleRaf);
		// Deferred so Canvas and the other drag handlers can settle positions first.
		settleRaf = win.requestAnimationFrame(() => {
			settleRaf = 0;
			if (!isEnabled()) return;
			const changedIds = new Set<string>();
			for (const node of canvas.nodes.values()) {
				const previous = snapshot.get(node.id);
				if (previous !== undefined && previous !== geometry(node)) changedIds.add(node.id);
			}
			if (changedIds.size > 0) onChanged(changedIds);
		});
	};

	wrapper.addEventListener("pointerdown", onPointerDown, true);
	wrapper.addEventListener("pointerup", onPointerUp);

	return () => {
		before = null;
		if (settleRaf) win.cancelAnimationFrame(settleRaf);
		settleRaf = 0;
		wrapper.removeEventListener("pointerdown", onPointerDown, true);
		wrapper.removeEventListener("pointerup", onPointerUp);
	};
}
