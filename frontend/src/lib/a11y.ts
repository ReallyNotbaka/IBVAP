import type { KeyboardEvent } from "react";

/**
 * Shared ARIA `tablist` keyboard navigation for horizontal tab sets.
 * Moves focus and activates adjacent tabs on ArrowLeft/ArrowRight/Home/End.
 */
export function handleTabListKeyDown<T extends string>(
  e: KeyboardEvent<HTMLElement>,
  orderedIds: readonly T[],
  currentId: T,
  onSelect: (nextId: T) => void
): void {
  let nextIdx = -1;
  const currentIdx = orderedIds.indexOf(currentId);
  if (currentIdx === -1) return;

  if (e.key === "ArrowRight") {
    nextIdx = (currentIdx + 1) % orderedIds.length;
  } else if (e.key === "ArrowLeft") {
    nextIdx = (currentIdx - 1 + orderedIds.length) % orderedIds.length;
  } else if (e.key === "Home") {
    nextIdx = 0;
  } else if (e.key === "End") {
    nextIdx = orderedIds.length - 1;
  } else {
    return;
  }

  const nextId = orderedIds[nextIdx];
  if (!nextId) return;

  e.preventDefault();
  onSelect(nextId);

  const tablist = e.currentTarget.closest('[role="tablist"]') ?? e.currentTarget;
  const buttons = tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  buttons[nextIdx]?.focus();
}
