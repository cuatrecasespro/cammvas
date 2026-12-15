import { ItemView, WorkspaceLeaf, setIcon, Menu, Platform, SearchComponent } from "obsidian";
import type { Canvas, CanvasNode, CanvasNodeFileData, CanvasView as CanvasViewType } from "../types/canvas-internal";
import { buildForest, TreeNode, getDescendants, getGroupIds, getNodeTitle } from "../mindmap/tree-model";
import { copyText } from "./clipboard";

export const OUTLINE_VIEW_TYPE = "cammvas-outline";

interface GroupInfo {
	node: CanvasNode;
	label: string;
	area: number;
	roots: TreeNode[];
}

/**
 * Sidebar panel listing root nodes grouped by canvas groups.
 * Styled with Obsidian's native tree-item classes to match the Outline panel.
 */
export class OutlineView extends ItemView {
	private canvasLeaf: WorkspaceLeaf | null = null;
	private collapsedGroups = new Set<string>();
	private collapsedNodes = new Set<string>();
	private selectedRoots = new Set<TreeNode>();
	private lastCanvas: Canvas | null = null;
	private groupIds: string[] = [];
	private draggedRoot: TreeNode | null = null;
	private dragSourceGroupId: string | null = null;
	/** Clears a pending grip-only drag permission when the pointer is released elsewhere. */
	private activeDragPermissionReset: (() => void) | null = null;
	private clearDragPermission = (): void => {
		this.activeDragPermissionReset?.();
		this.activeDragPermissionReset = null;
	};
	private clearDragPermissionListeners: (() => void) | null = null;
	private activeNodeId: string | null = null;
	private allItemEls = new Map<string, HTMLElement>();
	private groupElMap = new Map<string, HTMLElement>();
	private searchQuery = "";
	private navHeaderEl: HTMLElement | null = null;
	private collapseBtnEl: HTMLElement | null = null;
	private searchContainerEl: HTMLElement | null = null;
	private searchComponent: SearchComponent | null = null;
	private nodeDataById = new Map<string, CanvasNodeFileData>();
	private renderGeneration = 0;
	private nodeLabelEls = new Map<string, HTMLSpanElement>();
	zoomPadding = 0;
	onForestLayout: ((canvas: Canvas, groupId: string) => void) | null = null;
	onNodeTextChange: ((canvas: Canvas, node: CanvasNode, text: string) => void) | null = null;
	onAddSibling: ((canvas: Canvas, node: CanvasNode) => CanvasNode | null) | null = null;
	onAddChild: ((canvas: Canvas, node: CanvasNode) => CanvasNode | null) | null = null;
	onOutdent: ((canvas: Canvas, node: CanvasNode) => boolean) | null = null;
	onDeleteEmpty: ((canvas: Canvas, node: CanvasNode) => void) | null = null;

	constructor(leaf: WorkspaceLeaf) {
		super(leaf);
	}

	getViewType(): string {
		return OUTLINE_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Map outline";
	}

	getIcon(): string {
		return "list-tree";
	}

	onOpen(): Promise<void> {
		this.contentEl.addClass("cammvas-outline");
		// Pointerup is not guaranteed to bubble from an outline item when the
		// pointer is released outside the sidebar. Keep the handle-only drag gate
		// from leaking into the next interaction.
		const win = this.contentEl.win;
		win.addEventListener("pointerup", this.clearDragPermission, true);
		win.addEventListener("pointercancel", this.clearDragPermission, true);
		win.addEventListener("lostpointercapture", this.clearDragPermission, true);
		this.clearDragPermissionListeners = () => {
			win.removeEventListener("pointerup", this.clearDragPermission, true);
			win.removeEventListener("pointercancel", this.clearDragPermission, true);
			win.removeEventListener("lostpointercapture", this.clearDragPermission, true);
		};

		// Create nav-header on containerEl (sibling of view-content, like native Obsidian)
		const navHeader = this.containerEl.createDiv({ cls: "nav-header" });
		this.containerEl.insertBefore(navHeader, this.contentEl);
		this.navHeaderEl = navHeader;

		const navButtons = navHeader.createDiv({ cls: "nav-buttons-container" });

		// Search filter button
		const searchBtn = navButtons.createDiv({
			cls: "clickable-icon nav-action-button",
			attr: { "aria-label": "Search" },
		});
		setIcon(searchBtn, "search");

		// Collapse all / expand all button
		this.collapseBtnEl = navButtons.createDiv({
			cls: "clickable-icon nav-action-button",
			attr: { "aria-label": "Collapse all" },
		});
		setIcon(this.collapseBtnEl, "chevrons-down-up");
		this.collapseBtnEl.addEventListener("click", () => {
			if (!this.lastCanvas) return;
			const allCollapsed = this.groupIds.length > 0
				&& this.groupIds.every(id => this.collapsedGroups.has(id));
			if (allCollapsed) {
				this.collapsedGroups.clear();
			} else {
				for (const id of this.groupIds) this.collapsedGroups.add(id);
			}
			this.refresh(this.lastCanvas);
		});

		// Search input container
		this.searchContainerEl = navHeader.createDiv({ cls: "cammvas-outline-search-container" });
		this.searchContainerEl.hide();
		this.searchComponent = new SearchComponent(this.searchContainerEl);
		this.searchComponent.setPlaceholder("Filter...");
		this.searchComponent.onChange((value) => {
			this.searchQuery = value;
			this.applyFilter();
		});

		searchBtn.addEventListener("click", () => {
			if (!this.searchContainerEl || !this.searchComponent) return;
			if (this.searchContainerEl.isShown()) {
				this.searchContainerEl.hide();
				this.searchQuery = "";
				this.searchComponent.setValue("");
				this.applyFilter();
			} else {
				this.searchContainerEl.show();
				this.searchComponent.inputEl.focus();
			}
		});

		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.clear();
		this.clearDragPermissionListeners?.();
		this.clearDragPermissionListeners = null;
		if (this.navHeaderEl) {
			this.navHeaderEl.remove();
			this.navHeaderEl = null;
		}
		this.collapseBtnEl = null;
		this.searchContainerEl = null;
		this.searchComponent = null;
		return Promise.resolve();
	}

	/**
	 * Rebuild the outline from the current canvas state.
	 */
	refresh(canvas: Canvas): void {
		this.renderGeneration++;
		this.clearDragPermission();
		this.draggedRoot = null;
		this.dragSourceGroupId = null;
		this.contentEl.empty();
		this.selectedRoots.clear();
		this.groupElMap.clear();
		this.allItemEls.clear();
		this.nodeLabelEls.clear();
		this.lastCanvas = canvas;
		this.nodeDataById = new Map(canvas.getData().nodes.map((node) => [node.id, node]));

		// Store the canvas leaf for click navigation
		this.canvasLeaf = this.app.workspace.getLeavesOfType("canvas")
			.find(l => (l.view as unknown as CanvasViewType)?.canvas === canvas) ?? null;

		// Restore search state in the persistent search component
		if (this.searchComponent) {
			this.searchComponent.setValue(this.searchQuery);
		}

		const forest = buildForest(canvas);
		if (forest.length === 0) {
			this.contentEl.createDiv({
				cls: "cammvas-outline-empty",
				text: "No root nodes",
			});
			return;
		}

		// Collect canvas groups from serialized data (runtime nodes lack `type`)
		const groups: GroupInfo[] = [];
		for (const nd of canvas.getData().nodes) {
			if (nd.type !== "group") continue;
			const node = canvas.nodes.get(nd.id);
			if (!node) continue;
			groups.push({
				node,
				label: (nd.label || "").trim() || "Untitled Group",
				area: node.width * node.height,
				roots: [],
			});
		}

		// Sort groups by canvas position (top-to-bottom, left-to-right)
		groups.sort((a, b) => {
			const dy = a.node.y - b.node.y;
			if (Math.abs(dy) > 50) return dy;
			return a.node.x - b.node.x;
		});

		// Assign each root to the smallest containing group
		const ungrouped: TreeNode[] = [];
		for (const root of forest) {
			const cx = root.canvasNode.x + root.canvasNode.width / 2;
			const cy = root.canvasNode.y + root.canvasNode.height / 2;

			let bestGroup: GroupInfo | null = null;
			for (const g of groups) {
				if (
					cx >= g.node.x &&
					cx <= g.node.x + g.node.width &&
					cy >= g.node.y &&
					cy <= g.node.y + g.node.height
				) {
					if (!bestGroup || g.area < bestGroup.area) {
						bestGroup = g;
					}
				}
			}

			if (bestGroup) {
				bestGroup.roots.push(root);
			} else {
				ungrouped.push(root);
			}
		}

		// Render ungrouped roots in a drop zone (accepts trees dragged out of groups)
		const ungroupedZone = this.contentEl.createDiv({ cls: "cammvas-outline-ungrouped-zone" });
		ungroupedZone.addEventListener("dragover", (e) => {
			if (!this.draggedRoot || !this.dragSourceGroupId) return;
			e.preventDefault();
			ungroupedZone.addClass("is-drag-over");
		});
		ungroupedZone.addEventListener("dragleave", () => {
			ungroupedZone.removeClass("is-drag-over");
		});
		ungroupedZone.addEventListener("drop", (e) => {
			e.preventDefault();
			ungroupedZone.removeClass("is-drag-over");
			if (!this.draggedRoot || !this.dragSourceGroupId || !this.lastCanvas) return;
			this.ungroupTree(this.draggedRoot, this.dragSourceGroupId);
			this.draggedRoot = null;
			this.dragSourceGroupId = null;
		});
		for (const root of ungrouped) {
			this.renderRootItem(ungroupedZone, root, canvas, true);
		}
		ungroupedZone.toggleClass(
			"has-group-separator",
			ungrouped.length > 0 && groups.some((group) => group.roots.length > 0)
		);

		// Render each group with roots as a collapsible section
		for (const group of groups) {
			if (group.roots.length === 0) continue;
			this.renderGroup(group, canvas);
		}

		this.groupIds = groups.filter(g => g.roots.length > 0).map(g => g.node.id);
		const allCollapsed = this.groupIds.length > 0
			&& this.groupIds.every(id => this.collapsedGroups.has(id));
		if (this.collapseBtnEl) {
			setIcon(this.collapseBtnEl, allCollapsed ? "chevrons-up-down" : "chevrons-down-up");
			this.collapseBtnEl.setAttribute("aria-label", allCollapsed ? "Expand all" : "Collapse all");
		}

		if (this.searchQuery) this.applyFilter();

		// Restore active item highlight after rebuild
		if (this.activeNodeId) {
			const el = this.allItemEls.get(this.activeNodeId);
			if (el) el.addClass("is-active");
		}
	}

	private applyFilter(): void {
		const q = this.searchQuery.toLowerCase().trim();
		this.contentEl.toggleClass("is-searching", q !== "");

		for (const root of Array.from(this.contentEl.querySelectorAll<HTMLElement>(".cammvas-outline-root-tree"))) {
			const text = root.textContent?.toLowerCase() ?? "";
			root.toggleClass("is-hidden", q !== "" && !text.includes(q));
		}

		for (const group of Array.from(this.contentEl.querySelectorAll<HTMLElement>(":scope > .tree-item"))) {
			const header = group.querySelector<HTMLElement>(":scope > .cammvas-outline-group");
			if (!header) continue;
			const groupLabel = header.querySelector(".tree-item-inner span")?.textContent?.toLowerCase() ?? "";
			const groupLabelMatches = q !== "" && groupLabel.includes(q);
			if (groupLabelMatches) {
				for (const root of Array.from(group.querySelectorAll<HTMLElement>(".cammvas-outline-root-tree"))) {
					root.removeClass("is-hidden");
				}
			}
			const matches = groupLabelMatches || (group.textContent?.toLowerCase() ?? "").includes(q);
			group.toggleClass("is-hidden", q !== "" && !matches);
		}
	}

	/**
	 * Render a single root node as a tree-item.
	 */
	private renderRootItem(
		container: HTMLElement,
		root: TreeNode,
		canvas: Canvas,
		isUngrouped: boolean,
		groupId?: string
	): void {
		const treeItem = container.createDiv({ cls: "tree-item cammvas-outline-root-tree" });
		treeItem.dataset.nodeId = root.canvasNode.id;
		const self = treeItem.createDiv({
			cls: "tree-item-self is-clickable cammvas-outline-item",
		});
		if (root.children.length > 0) {
			const collapseIcon = self.createDiv({ cls: "tree-item-icon collapse-icon" });
			setIcon(collapseIcon, "right-triangle");
			treeItem.toggleClass("is-collapsed", this.collapsedNodes.has(root.canvasNode.id));
			collapseIcon.addEventListener("click", (e) => {
				e.stopPropagation();
				this.toggleNodeCollapse(treeItem, root.canvasNode.id);
			});
		}

		const dragHandle = Platform.isMobile
			? null
			: self.createDiv({ cls: "tree-item-icon cammvas-outline-drag-handle" });
		if (dragHandle) setIcon(dragHandle, "grip-vertical");

		this.renderNodeLabel(self, root.canvasNode, canvas);

		// Handle-based drag: only start drag when pointerdown on grip icon
		if (dragHandle) {
			let dragAllowed = false;
			const resetDragAllowed = () => {
				dragAllowed = false;
				if (this.activeDragPermissionReset === resetDragAllowed) {
					this.activeDragPermissionReset = null;
				}
			};
			dragHandle.addEventListener("pointerdown", () => {
				this.clearDragPermission();
				dragAllowed = true;
				this.activeDragPermissionReset = resetDragAllowed;
			});
			self.addEventListener("pointerup", resetDragAllowed);
			self.addEventListener("pointercancel", resetDragAllowed);
			self.addEventListener("lostpointercapture", resetDragAllowed);
			self.setAttribute("draggable", "true");
			self.addEventListener("dragstart", (e) => {
				if (!dragAllowed) { e.preventDefault(); return; }
				resetDragAllowed();
				this.draggedRoot = root;
				this.dragSourceGroupId = groupId ?? null;
				self.addClass("is-dragging");
				e.dataTransfer?.setData("text/plain", root.canvasNode.id);
			});
			self.addEventListener("dragend", () => {
				self.removeClass("is-dragging");
				this.draggedRoot = null;
				this.dragSourceGroupId = null;
				for (const [, el] of this.groupElMap) el.removeClass("is-drag-over");
			});
		}

		this.allItemEls.set(root.canvasNode.id, self);

		self.addEventListener("click", (e) => {
			if (isUngrouped && e.ctrlKey) {
				// Toggle multi-selection
				if (this.selectedRoots.has(root)) {
					this.selectedRoots.delete(root);
					self.removeClass("is-selected");
				} else {
					this.selectedRoots.add(root);
					self.addClass("is-selected");
				}
				return;
			}

			this.clearSelection();
			this.setActiveItem(root.canvasNode.id);
			if (this.canvasLeaf) {
				this.app.workspace.setActiveLeaf(this.canvasLeaf, { focus: true });
			}
			const node = root.canvasNode;
			canvas.selectOnly(node);
			const pad = this.zoomPadding;
			const cx = node.x + node.width / 2;
			const cy = node.y + node.height / 2;
			canvas.zoomToBbox({
				minX: cx - pad,
				minY: cy - pad,
				maxX: cx + pad,
				maxY: cy + pad,
			});
		});

		self.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			const menu = new Menu();
			menu.addItem((item) => {
				item.setTitle("Copy node link")
					.setIcon("link")
					.onClick(() => {
						const canvasPath = canvas.view.file.path;
						void copyText(
							self.win,
							`obsidian://cammvas-navigate?canvas=${encodeURIComponent(canvasPath)}&id=${root.canvasNode.id}`,
							"Node link copied"
						);
					});
			});
			if (isUngrouped) {
				if (!this.selectedRoots.has(root)) {
					this.clearSelection();
					this.selectedRoots.add(root);
					self.addClass("is-selected");
				}
				const count = this.selectedRoots.size;
				menu.addItem((item) => {
					item.setTitle(`Create group (${count} root${count > 1 ? "s" : ""})`)
						.setIcon("group")
						.onClick(() => this.createGroupFromSelection());
				});
			}
			menu.showAtMouseEvent(e);
		});

		if (root.children.length > 0) {
			const children = treeItem.createDiv({ cls: "tree-item-children" });
			for (const child of root.children) this.renderChildItem(children, child, canvas);
		}
	}

	private renderChildItem(container: HTMLElement, node: TreeNode, canvas: Canvas): void {
		const treeItem = container.createDiv({ cls: "tree-item cammvas-outline-node-tree" });
		treeItem.dataset.nodeId = node.canvasNode.id;
		const self = treeItem.createDiv({
			cls: "tree-item-self is-clickable cammvas-outline-item",
		});
		const collapseIcon = self.createDiv({ cls: "tree-item-icon collapse-icon" });
		if (node.children.length > 0) {
			setIcon(collapseIcon, "right-triangle");
			treeItem.toggleClass("is-collapsed", this.collapsedNodes.has(node.canvasNode.id));
			collapseIcon.addEventListener("click", (e) => {
				e.stopPropagation();
				this.toggleNodeCollapse(treeItem, node.canvasNode.id);
			});
		}

		this.renderNodeLabel(self, node.canvasNode, canvas);
		this.allItemEls.set(node.canvasNode.id, self);

		self.addEventListener("click", () => this.navigateToNode(canvas, node.canvasNode));
		self.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			const menu = new Menu();
			menu.addItem((item) => {
				item.setTitle("Copy node link")
					.setIcon("link")
					.onClick(() => {
						const canvasPath = canvas.view.file.path;
						void copyText(
							self.win,
							`obsidian://cammvas-navigate?canvas=${encodeURIComponent(canvasPath)}&id=${node.canvasNode.id}`,
							"Node link copied"
						);
					});
			});
			menu.showAtMouseEvent(e);
		});

		if (node.children.length > 0) {
			const children = treeItem.createDiv({ cls: "tree-item-children" });
			for (const child of node.children) this.renderChildItem(children, child, canvas);
		}
	}

	private toggleNodeCollapse(treeItem: HTMLElement, nodeId: string): void {
		if (this.collapsedNodes.has(nodeId)) {
			this.collapsedNodes.delete(nodeId);
			treeItem.removeClass("is-collapsed");
		} else {
			this.collapsedNodes.add(nodeId);
			treeItem.addClass("is-collapsed");
		}
	}

	private renderNodeLabel(self: HTMLElement, node: CanvasNode, canvas: Canvas): void {
		const labelContainer = self.createDiv({ cls: "tree-item-inner" });
		const label = labelContainer.createSpan({ text: getNodeTitle(node, this.nodeDataById.get(node.id)) });
		this.nodeLabelEls.set(node.id, label);
		label.addEventListener("dblclick", (event) => {
			event.stopPropagation();
			this.startNodeEdit(label, node, canvas);
		});
	}

	private startNodeEdit(label: HTMLSpanElement, node: CanvasNode, canvas: Canvas): void {
		if (label.contentEditable === "true") return;
		const originalText = getNodeTitle(node, this.nodeDataById.get(node.id));
		label.contentEditable = "true";
		label.focus();
		const range = label.doc.createRange();
		range.selectNodeContents(label);
		const selection = label.win.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);

		let done = false;
		const finish = (restore: boolean) => {
			if (done) return;
			done = true;
			const text = (label.textContent ?? "").trim();
			label.contentEditable = "false";
			cleanup();
			if (restore) {
				label.textContent = originalText;
				return;
			}
			if (text && text !== originalText) this.onNodeTextChange?.(canvas, node, text);
		};
		const focusNode = (nodeId: string) => {
			this.contentEl.win.setTimeout(() => {
				const nextLabel = this.nodeLabelEls.get(nodeId);
				const nextNode = canvas.nodes.get(nodeId);
				if (nextLabel && nextNode) this.startNodeEdit(nextLabel, nextNode, canvas);
			}, 0);
		};
		const onKeydown = (event: KeyboardEvent) => {
			event.stopPropagation();
			if (event.key === "Escape") {
				event.preventDefault();
				finish(true);
				return;
			}
			if (event.key === "Backspace" && !(label.textContent ?? "").trim()) {
				event.preventDefault();
				finish(false);
				this.onDeleteEmpty?.(canvas, node);
				return;
			}
			if (event.key === "Enter") {
				event.preventDefault();
				finish(false);
				const sibling = this.onAddSibling?.(canvas, node);
				if (sibling) focusNode(sibling.id);
				return;
			}
			if (event.key === "Tab") {
				event.preventDefault();
				finish(false);
				if (event.shiftKey) {
					if (this.onOutdent?.(canvas, node)) focusNode(node.id);
				} else {
					const child = this.onAddChild?.(canvas, node);
					if (child) focusNode(child.id);
				}
			}
		};
		const onBlur = () => finish(false);
		const cleanup = () => {
			label.removeEventListener("keydown", onKeydown);
			label.removeEventListener("blur", onBlur);
		};
		label.addEventListener("keydown", onKeydown);
		label.addEventListener("blur", onBlur);
	}

	private navigateToNode(canvas: Canvas, node: CanvasNode): void {
		this.clearSelection();
		this.setActiveItem(node.id);
		if (this.canvasLeaf) {
			this.app.workspace.setActiveLeaf(this.canvasLeaf, { focus: true });
		}
		canvas.selectOnly(node);
		const cx = node.x + node.width / 2;
		const cy = node.y + node.height / 2;
		canvas.zoomToBbox({
			minX: cx - this.zoomPadding,
			minY: cy - this.zoomPadding,
			maxX: cx + this.zoomPadding,
			maxY: cy + this.zoomPadding,
		});
	}

	private clearSelection(): void {
		for (const root of this.selectedRoots) {
			this.allItemEls.get(root.canvasNode.id)?.removeClass("is-selected");
		}
		this.selectedRoots.clear();
	}

	private setActiveItem(nodeId: string): void {
		if (this.activeNodeId) {
			this.allItemEls.get(this.activeNodeId)?.removeClass("is-active");
		}
		this.activeNodeId = nodeId;
		const el = this.allItemEls.get(nodeId);
		this.revealItem(el);
		el?.addClass("is-active");
		el?.scrollIntoView({ block: "nearest" });
	}

	private revealItem(item: HTMLElement | undefined): void {
		let ancestor = item?.parentElement?.parentElement?.closest<HTMLElement>(".tree-item.is-collapsed") ?? null;
		while (ancestor) {
			ancestor.removeClass("is-collapsed");
			const nodeId = ancestor.dataset.nodeId;
			const groupId = ancestor.dataset.groupId;
			if (nodeId) this.collapsedNodes.delete(nodeId);
			if (groupId) this.collapsedGroups.delete(groupId);
			ancestor = ancestor.parentElement?.closest<HTMLElement>(".tree-item.is-collapsed") ?? null;
		}
	}

	private clearActiveItem(): void {
		if (this.activeNodeId) {
			this.allItemEls.get(this.activeNodeId)?.removeClass("is-active");
		}
		this.activeNodeId = null;
	}

	/**
	 * Sync outline highlight from the current canvas selection.
	 */
	syncHighlightFromCanvas(canvas: Canvas): void {
		if (canvas.selection.size !== 1) {
			this.clearActiveItem();
			return;
		}
		let nodeId: string | null = null;
		for (const item of canvas.selection) {
			if ("nodeEl" in item) nodeId = item.id;
		}
		if (!nodeId) {
			this.clearActiveItem();
			return;
		}
		if (this.allItemEls.has(nodeId)) {
			this.setActiveItem(nodeId);
		} else {
			this.clearActiveItem();
		}
	}



	private createGroupFromSelection(): void {
		const canvas = this.lastCanvas;
		if (!canvas || this.selectedRoots.size === 0) return;

		// Collect all canvas nodes: selected roots + their descendants
		const allNodes: CanvasNode[] = [];
		for (const root of this.selectedRoots) {
			allNodes.push(root.canvasNode);
			for (const desc of getDescendants(root)) {
				allNodes.push(desc.canvasNode);
			}
		}

		// Compute bounding box
		const PADDING = 20;
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const node of allNodes) {
			minX = Math.min(minX, node.x);
			minY = Math.min(minY, node.y);
			maxX = Math.max(maxX, node.x + node.width);
			maxY = Math.max(maxY, node.y + node.height);
		}
		minX -= PADDING;
		minY -= PADDING;
		maxX += PADDING;
		maxY += PADDING;

		const group = canvas.createGroupNode({
			pos: { x: minX, y: minY },
			size: { width: maxX - minX, height: maxY - minY },
			label: "",
		});

		canvas.requestSave();

		// Focus canvas and start editing the group label
		if (this.canvasLeaf) {
			this.app.workspace.setActiveLeaf(this.canvasLeaf, { focus: true });
		}
		canvas.selectOnly(group);
		this.contentEl.win.setTimeout(() => {
			if (
				this.lastCanvas !== canvas
				|| canvas.nodes.get(group.id) !== group
				|| !group.nodeEl?.isConnected
				|| !canvas.selection.has(group)
			) return;
			group.startEditing();
		}, 50);

		this.clearSelection();
	}

	/**
	 * Render a group as a collapsible tree-item section.
	 */
	private renderGroup(group: GroupInfo, canvas: Canvas): void {
		const renderGeneration = this.renderGeneration;
		const isCollapsed = this.collapsedGroups.has(group.node.id);

		const treeItem = this.contentEl.createDiv({
			cls: "tree-item" + (isCollapsed ? " is-collapsed" : ""),
		});
		treeItem.dataset.groupId = group.node.id;

		const self = treeItem.createDiv({
			cls: "tree-item-self is-clickable cammvas-outline-group",
		});

		const collapseIcon = self.createDiv({ cls: "tree-item-icon collapse-icon" });
		setIcon(collapseIcon, "right-triangle");

		const labelContainer = self.createDiv({ cls: "tree-item-inner" });
		const labelSpan = labelContainer.createSpan({ text: group.label });
		labelContainer.createSpan({ cls: "cammvas-outline-group-count", text: `${group.roots.length}` });

		// Drop target for drag-and-drop
		this.groupElMap.set(group.node.id, self);
		self.addEventListener("dragover", (e) => {
			if (!this.draggedRoot) return;
			e.preventDefault();
			self.addClass("is-drag-over");
		});
		self.addEventListener("dragleave", () => {
			self.removeClass("is-drag-over");
		});
		self.addEventListener("drop", (e) => {
			e.preventDefault();
			self.removeClass("is-drag-over");
			if (!this.draggedRoot || !this.lastCanvas) return;
			if (this.dragSourceGroupId === group.node.id) return;
			this.moveTreeToGroup(this.draggedRoot, group.node.id, this.dragSourceGroupId);
			this.draggedRoot = null;
			this.dragSourceGroupId = null;
		});

		// Delayed click to toggle collapse (avoids conflict with dblclick rename)
		let clickTimer: number | null = null;
		self.addEventListener("click", () => {
			if (clickTimer !== null) {
				this.contentEl.win.clearTimeout(clickTimer);
				clickTimer = null;
				return;
			}
			clickTimer = this.contentEl.win.setTimeout(() => {
				clickTimer = null;
				if (
					this.renderGeneration !== renderGeneration
					|| this.lastCanvas !== canvas
					|| !treeItem.isConnected
				) return;
				if (this.collapsedGroups.has(group.node.id)) {
					this.collapsedGroups.delete(group.node.id);
					treeItem.removeClass("is-collapsed");
				} else {
					this.collapsedGroups.add(group.node.id);
					treeItem.addClass("is-collapsed");
				}
			}, 250);
		});

		// Double-click to rename group
		self.addEventListener("dblclick", () => {
			if (clickTimer !== null) {
				this.contentEl.win.clearTimeout(clickTimer);
				clickTimer = null;
			}
			this.startGroupRename(labelSpan, group, canvas);
		});

		// Context menu with forest layout and rename options
		self.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			const menu = new Menu();
			menu.addItem((item) => {
				item.setTitle("Rename group")
					.setIcon("pencil")
					.onClick(() => this.startGroupRename(labelSpan, group, canvas));
			});
			menu.addItem((item) => {
				item.setTitle("Layout forest")
					.setIcon("layout-grid")
					.onClick(() => {
						if (this.lastCanvas && this.onForestLayout) {
							this.onForestLayout(this.lastCanvas, group.node.id);
						}
					});
			});
			menu.showAtMouseEvent(e);
		});

		const childrenContainer = treeItem.createDiv({ cls: "tree-item-children" });
		for (const root of group.roots) {
			this.renderRootItem(childrenContainer, root, canvas, false, group.node.id);
		}
	}

	private moveTreeToGroup(root: TreeNode, targetGroupId: string, sourceGroupId: string | null): void {
		const canvas = this.lastCanvas;
		if (!canvas) return;

		const group = canvas.nodes.get(targetGroupId);
		if (!group) return;

		// Move entire subtree into the target group, preserving relative positions
		const targetX = group.x + group.width / 2 - root.canvasNode.width / 2;
		const targetY = group.y + group.height / 2 - root.canvasNode.height / 2;
		const dx = targetX - root.canvasNode.x;
		const dy = targetY - root.canvasNode.y;
		root.canvasNode.moveTo({ x: targetX, y: targetY });
		for (const desc of getDescendants(root)) {
			desc.canvasNode.moveTo({ x: desc.canvasNode.x + dx, y: desc.canvasNode.y + dy });
		}

		if (this.onForestLayout) {
			this.onForestLayout(canvas, targetGroupId);
			if (sourceGroupId) {
				this.onForestLayout(canvas, sourceGroupId);
			}
		}
	}

	private ungroupTree(root: TreeNode, sourceGroupId: string): void {
		const canvas = this.lastCanvas;
		if (!canvas) return;

		// Find a safe position below all groups
		const groupNodeIds = getGroupIds(canvas);
		let maxY = -Infinity;
		for (const gid of groupNodeIds) {
			const g = canvas.nodes.get(gid);
			if (g) maxY = Math.max(maxY, g.y + g.height);
		}
		const MARGIN = 80;
		const dx = 0;
		const dy = (maxY + MARGIN) - root.canvasNode.y;
		root.canvasNode.moveTo({ x: root.canvasNode.x, y: maxY + MARGIN });
		for (const desc of getDescendants(root)) {
			desc.canvasNode.moveTo({ x: desc.canvasNode.x + dx, y: desc.canvasNode.y + dy });
		}

		if (this.onForestLayout) {
			this.onForestLayout(canvas, sourceGroupId);
		}
	}

	private startGroupRename(labelSpan: HTMLSpanElement, group: GroupInfo, canvas: Canvas): void {
		const originalText = labelSpan.textContent ?? "";
		labelSpan.contentEditable = "true";
		labelSpan.focus();

		const range = labelSpan.doc.createRange();
		range.selectNodeContents(labelSpan);
		const sel = labelSpan.win.getSelection();
		sel?.removeAllRanges();
		sel?.addRange(range);

		let done = false;

		const commit = () => {
			if (done) return;
			done = true;
			const newLabel = (labelSpan.textContent ?? "").trim() || "Untitled Group";
			labelSpan.contentEditable = "false";
			labelSpan.textContent = newLabel;
			cleanup();

			if (newLabel === originalText) return;

			const data = canvas.getData();
			const nodeData = data.nodes.find(n => n.id === group.node.id);
			if (nodeData) {
				nodeData.label = newLabel;
				canvas.setData(data);
			}
		};

		const cancel = () => {
			done = true;
			labelSpan.contentEditable = "false";
			labelSpan.textContent = originalText;
			cleanup();
		};

		const onKeydown = (e: KeyboardEvent) => {
			e.stopPropagation();
			if (e.key === "Enter") {
				e.preventDefault();
				commit();
			} else if (e.key === "Escape") {
				e.preventDefault();
				cancel();
			}
		};

		const onBlur = () => commit();
		const onClick = (e: MouseEvent) => e.stopPropagation();

		const cleanup = () => {
			labelSpan.removeEventListener("keydown", onKeydown);
			labelSpan.removeEventListener("blur", onBlur);
			labelSpan.removeEventListener("click", onClick);
		};

		labelSpan.addEventListener("keydown", onKeydown);
		labelSpan.addEventListener("blur", onBlur);
		labelSpan.addEventListener("click", onClick);
	}

	/**
	 * Clear the outline (no canvas active).
	 */
	clear(): void {
		this.renderGeneration++;
		this.clearDragPermission();
		this.canvasLeaf = null;
		this.lastCanvas = null;
		this.selectedRoots.clear();
		this.groupElMap.clear();
		this.allItemEls.clear();
		this.nodeDataById.clear();
		this.nodeLabelEls.clear();
		this.collapsedGroups.clear();
		this.collapsedNodes.clear();
		this.activeNodeId = null;
		this.draggedRoot = null;
		this.dragSourceGroupId = null;
		this.contentEl.empty();
		this.contentEl.createDiv({
			cls: "cammvas-outline-empty",
			text: "Open a canvas to see root nodes",
		});
	}
}
