import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent } from "react";
import { canMoveGroup, groupParent } from "../serverGroups";
import type { GroupMoveTarget, ServerDropPosition } from "../serverGroups";

export interface TreeMoveHandlers {
  onMoveServer: (id: string, group: string, anchor?: string, position?: ServerDropPosition) => void;
  onMoveGroup: (group: string, target: GroupMoveTarget) => void;
}

type TreeItem =
  | { kind: "server"; serverId: string }
  | { kind: "group"; group: string };

type DropTarget =
  | { kind: "server"; serverId: string; group: string; position: ServerDropPosition }
  | { kind: "group"; group: string; position: "before" | "inside" | "after" }
  | { kind: "root" };

interface Gesture {
  pointerId: number;
  source: HTMLElement;
  tree: HTMLElement;
  item: TreeItem;
  x: number;
  y: number;
}

const groupDestination = (target: Exclude<DropTarget, { kind: "server" }>): GroupMoveTarget => {
  if (target.kind === "root") return { parent: "", position: "end" };
  if (target.position === "inside") return { parent: target.group, position: "end" };
  return { parent: groupParent(target.group), anchor: target.group, position: target.position };
};

// Pointer capture keeps events on the source row. Hit-test the actual row under the pointer.
function targetAt({ tree, item, x, y }: Gesture, groups: string[]): DropTarget | undefined {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-tree-group], .tree-root-drop-zone");
  if (!row || !tree.contains(row)) return;
  const { treeGroup: group, serverId } = row.dataset;
  const bounds = row.getBoundingClientRect();
  const ratio = (y - bounds.top) / bounds.height;
  if (item.kind === "server") {
    if (group === undefined) return { kind: "root" };
    if (!serverId) return { kind: "group", group, position: "inside" };
    if (serverId === item.serverId) return;
    return { kind: "server", group, serverId, position: ratio < 0.5 ? "before" : "after" };
  }
  if (serverId) return;
  const target: DropTarget = group
    ? { kind: "group", group, position: ratio < 0.28 ? "before" : ratio > 0.72 ? "after" : "inside" }
    : { kind: "root" };
  if (canMoveGroup(groups, item.group, groupDestination(target))) return target;
}

function sameTarget(a?: DropTarget, b?: DropTarget) {
  if (a?.kind === "server" && b?.kind === "server") return a.serverId === b.serverId && a.position === b.position;
  if (a?.kind === "group" && b?.kind === "group") return a.group === b.group && a.position === b.position;
  return a?.kind === b?.kind;
}

// Tauri handles native file drops on Windows, so internal sorting must not use HTML drag events.
export function useServerTreeDrag(disabled: boolean, groups: string[], { onMoveServer, onMoveGroup }: TreeMoveHandlers) {
  const gesture = useRef<Gesture>();
  // Keep this set through the click that browsers dispatch after pointerup.
  const didDrag = useRef(false);
  const [draggedItem, setDraggedItem] = useState<TreeItem>();
  const [dropTarget, setDropTarget] = useState<DropTarget>();

  const cancel = useCallback(() => {
    const current = gesture.current;
    if (!current) return;
    gesture.current = undefined;
    if (current.source.hasPointerCapture(current.pointerId)) {
      current.source.releasePointerCapture(current.pointerId);
    }
    setDraggedItem(undefined);
    setDropTarget(undefined);
  }, []);

  useEffect(() => {
    if (disabled) cancel();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [cancel, disabled]);

  useEffect(() => {
    if (!draggedItem) return;
    let frame: number;
    const scroll = () => {
      const current = gesture.current;
      if (!current) return;
      if (!current.source.isConnected) return cancel();
      const { tree, x, y } = current;
      const { top, bottom, left, right } = tree.getBoundingClientRect();
      if (x >= left && x < right && y >= top && y < bottom) {
        if (y < top + 24) tree.scrollTop -= 8;
        else if (y > bottom - 24) tree.scrollTop += 8;
      }
      frame = requestAnimationFrame(scroll);
    };
    frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  }, [cancel, draggedItem]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || gesture.current) return;
    didDrag.current = false;
    const target = event.target as Element;
    if (disabled || target.closest("button")) return;
    if (event.pointerType === "touch" && !target.closest(".tree-drag-handle")) return;
    const source = target.closest<HTMLElement>("[data-tree-group]");
    if (!source) return;
    const { treeGroup: group = "", serverId } = source.dataset;
    if (!serverId && !group) return;
    source.setPointerCapture(event.pointerId);
    gesture.current = {
      pointerId: event.pointerId, source, tree: event.currentTarget,
      item: serverId ? { kind: "server", serverId } : { kind: "group", group },
      x: event.clientX, y: event.clientY,
    };
  };

  const updateTarget = () => {
    const current = gesture.current;
    if (!current || !didDrag.current) return;
    const next = targetAt(current, groups);
    setDropTarget((previous) => sameTarget(previous, next) ? previous : next);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    if (!didDrag.current) {
      if (Math.hypot(event.clientX - current.x, event.clientY - current.y) < 5) return;
      didDrag.current = true;
      setDraggedItem(current.item);
    }
    current.x = event.clientX;
    current.y = event.clientY;
    updateTarget();
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const { item } = current;
    const target = !disabled && didDrag.current
      ? targetAt({ ...current, x: event.clientX, y: event.clientY }, groups)
      : undefined;
    cancel();
    if (!target) return;
    if (item.kind === "server") {
      if (target.kind === "server") onMoveServer(item.serverId, target.group, target.serverId, target.position);
      else onMoveServer(item.serverId, target.kind === "group" ? target.group : "");
    } else if (target.kind !== "server") {
      onMoveGroup(item.group, groupDestination(target));
    }
  };

  const onCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.pointerId === event.pointerId) cancel();
  };
  const preventDragClick = (event: MouseEvent<HTMLDivElement>) => {
    if (didDrag.current && event.detail > 0) event.stopPropagation();
  };

  return {
    draggedItem, dropTarget,
    treeHandlers: {
      onPointerDown, onPointerMove, onPointerUp, onScroll: updateTarget,
      onPointerCancel: onCancel, onLostPointerCapture: onCancel,
      onClickCapture: preventDragClick, onDoubleClickCapture: preventDragClick,
    },
  };
}
