import { useRef } from "react";

/**
 * Sends focus back to where it was before an overlay opened.
 * Radix only does this when the overlay has its own Trigger, so overlays opened by state would drop focus on the body.
 * If the user has already moved focus elsewhere, as they can with a non-modal panel, it is left alone.
 */
export function useReturnFocus() {
  const origin = useRef<Element | null>(null);
  return {
    remember: () => { origin.current = document.activeElement; },
    restore: (event: Event) => {
      const target = origin.current;
      const lost = !document.activeElement || document.activeElement === document.body;
      if (event.defaultPrevented || !lost || !(target instanceof HTMLElement) || target === document.body || !target.isConnected) return;
      event.preventDefault();
      target.focus();
    },
  };
}
