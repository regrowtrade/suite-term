'use client';

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

/** Los atajos nunca actúan mientras se escribe ni con un diálogo abierto. */
export function shortcutBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.repeat || event.isComposing) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return true;
  const target = event.target;
  if (target instanceof Element && target.closest(EDITABLE)) return true;
  return document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], :popover-open') !== null;
}
