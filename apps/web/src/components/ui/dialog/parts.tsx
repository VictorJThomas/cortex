"use client";

import { X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { cn } from "../lib/cn";

/** Shared by Dialog and Drawer so both read the same. */
export function OverlayHeader({ title, description }: { title: string; description?: string | undefined }) {
  return (
    <div className="flex flex-col gap-1 px-6 pb-3 pr-14 pt-5">
      <DialogPrimitive.Title className="text-title text-primary">{title}</DialogPrimitive.Title>
      {description && <DialogPrimitive.Description className="text-body text-secondary">{description}</DialogPrimitive.Description>}
    </div>
  );
}

/** Last in the DOM so initial focus lands on content, not on the way out. Positioned top right. */
export function OverlayClose({ label = "Close" }: { label?: string }) {
  return (
    <DialogPrimitive.Close
      aria-label={label}
      className="focus-ring transition-state absolute right-3 top-3 inline-flex size-7 items-center justify-center rounded-control text-secondary hover:bg-hover hover:text-primary"
    >
      <X aria-hidden className="size-4" />
    </DialogPrimitive.Close>
  );
}

/** Takes a Tab stop only while it overflows, so long text can be scrolled from the keyboard. */
export function OverlayBody({ className, ...props }: ComponentProps<"div">) {
  const ref = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setScrolls(node.scrollHeight > node.clientHeight));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} tabIndex={scrolls ? 0 : undefined} className={cn("focus-ring-inset min-h-0 flex-1 overflow-y-auto px-6 py-2 text-body text-primary", className)} {...props} />;
}

export function OverlayFooter({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex flex-col-reverse gap-2 border-t border-subtle px-6 py-4 sm:flex-row sm:justify-end", className)} {...props} />;
}
