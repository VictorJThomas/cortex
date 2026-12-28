"use client";

import { Tooltip as TooltipPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../lib/cn";

/** Wrap the app once. A short delay avoids flicker while moving the pointer; the skip window makes neighbours feel instant. */
export function TooltipProvider({ delayDuration = 400, skipDelayDuration = 300, ...props }: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration} {...props} />;
}

export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export interface TooltipContentProps extends ComponentProps<typeof TooltipPrimitive.Content> {
  container?: HTMLElement | null | undefined;
}

/** Supplementary text only: anything needed to use the control belongs in its label or on the page. */
export function TooltipContent({ container, className, sideOffset = 6, children, ...props }: TooltipContentProps) {
  return (
    <TooltipPrimitive.Portal container={container}>
      <TooltipPrimitive.Content
        data-motion="pop"
        sideOffset={sideOffset}
        className={cn("z-50 max-w-72 rounded-item bg-tooltip-bg px-2 py-1 text-label text-tooltip-text", className)}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}
