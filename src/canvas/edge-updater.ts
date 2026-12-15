import type { Canvas, CanvasNode, NodeSide } from "../types/canvas-internal";

export type EdgeOrientation = "horizontal" | "vertical";

// Canvas pointer handlers run after toolbar clicks, so retain the explicitly
// selected layout instead of inferring a different axis from a single edge.
const canvasOrientations = new WeakMap<Canvas, EdgeOrientation>();

export function setEdgeOrientation(canvas: Canvas, orientation: EdgeOrientation): void {
	canvasOrientations.set(canvas, orientation);
}

interface NodeCenter {
	cx: number;
	cy: number;
}

function getCenter(node: CanvasNode): NodeCenter {
	return {
		cx: node.x + node.width / 2,
		cy: node.y + node.height / 2,
	};
}

/**
 * Compute the optimal connection sides for an edge based on
 * the relative positions of the two connected nodes.
 * Uses a dominant-axis heuristic: whichever axis has the larger
 * center-to-center distance determines the side pair.
 */
export function computeEdgeSides(
	fromNode: CanvasNode,
	toNode: CanvasNode,
	orientation?: EdgeOrientation
): { fromSide: NodeSide; toSide: NodeSide } {
	const fromCenter = getCenter(fromNode);
	const toCenter = getCenter(toNode);

	const dx = toCenter.cx - fromCenter.cx;
	const dy = toCenter.cy - fromCenter.cy;

	if (orientation === "vertical" || (!orientation && Math.abs(dy) > Math.abs(dx))) {
		return dy >= 0
			? { fromSide: "bottom", toSide: "top" }
			: { fromSide: "top", toSide: "bottom" };
	}

	if (dx >= 0) {
		return { fromSide: "right", toSide: "left" };
	} else {
		return { fromSide: "left", toSide: "right" };
	}
}

/**
 * Update the from/to sides of all edges in the canvas
 * to match the current positions of their connected nodes.
 * Only mutates edges whose sides actually changed.
 */
export function updateAllEdgeSides(canvas: Canvas, orientation?: EdgeOrientation, scope?: ReadonlySet<string>): void {
	if (orientation && !scope) setEdgeOrientation(canvas, orientation);
	const effectiveOrientation = orientation ?? canvasOrientations.get(canvas);
	let changed = false;

	for (const edge of canvas.edges.values()) {
		const fromNode = edge.from.node;
		const toNode = edge.to.node;

		if (!fromNode || !toNode) continue;
		if (scope && (!scope.has(fromNode.id) || !scope.has(toNode.id))) continue;

		const { fromSide, toSide } = computeEdgeSides(fromNode, toNode, effectiveOrientation);

		if (edge.from.side !== fromSide || edge.to.side !== toSide) {
			edge.from.side = fromSide;
			edge.to.side = toSide;
			changed = true;
		}
	}

	if (changed) {
		canvas.requestFrame();
		canvas.requestSave();
	}
}

/**
 * Register pointer listeners on the canvas wrapper that update
 * edge connection sides both during and after node drags.
 * Uses a throttled pointermove for live updates and an immediate
 * pointerup for a final correction when the drag ends.
 * Returns a cleanup function to remove the listeners.
 */
export function registerDragEndHandler(canvas: Canvas): () => void {
	let lastMoveUpdate = 0;
	const THROTTLE_MS = 40; // ~25fps — responsive but not wasteful

	const moveHandler = (e: PointerEvent) => {
		// Touch gets one final update on pointerup instead of scanning every edge while dragging.
		if (e.pointerType === "touch") return;
		// Only update while a button is pressed (i.e. during a drag)
		if (e.buttons === 0) return;

		const now = Date.now();
		if (now - lastMoveUpdate < THROTTLE_MS) return;
		lastMoveUpdate = now;

		updateAllEdgeSides(canvas);
	};

	const upHandler = (e: PointerEvent) => {
		if (e.pointerType === "touch" && !e.isPrimary) return;
		updateAllEdgeSides(canvas);
	};

	const cancelHandler = () => {
		lastMoveUpdate = 0;
	};

	canvas.wrapperEl?.addEventListener("pointermove", moveHandler);
	canvas.wrapperEl?.addEventListener("pointerup", upHandler);
	canvas.wrapperEl?.addEventListener("pointercancel", cancelHandler);

	return () => {
		canvas.wrapperEl?.removeEventListener("pointermove", moveHandler);
		canvas.wrapperEl?.removeEventListener("pointerup", upHandler);
		canvas.wrapperEl?.removeEventListener("pointercancel", cancelHandler);
	};
}
