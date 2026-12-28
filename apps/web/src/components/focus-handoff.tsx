'use client';
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

// Read when focus moves, not at mount: the target may be attached after these children.
const focus = (to: RefObject<HTMLElement | null>) => to.current?.focus();

/** Wraps controls that may disappear: if one had focus when it did, focus moves to `to`. */
export function FocusHandoff({ to, className, children }: {
  /** Must stay mounted after the children are gone. */
  to: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // A layout cleanup runs before the node leaves the document, while focus can still be read.
  useLayoutEffect(() => {
    const node = ref.current;
    return () => {
      if (node?.contains(document.activeElement)) focus(to);
    };
  }, [to]);
  return <div ref={ref} className={className}>{children}</div>;
}
