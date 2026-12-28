"use client";

import { cva, type VariantProps } from "class-variance-authority";
import { LoaderCircle } from "lucide-react";
import { Slot } from "radix-ui";
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import { cn } from "../lib/cn";

export const buttonVariants = cva(
  [
    "relative inline-flex shrink-0 cursor-pointer select-none items-center justify-center whitespace-nowrap rounded-control font-medium",
    "focus-ring transition-state [&_svg]:size-4 [&_svg]:shrink-0",
    "aria-disabled:cursor-not-allowed aria-disabled:opacity-55",
  ],
  {
    variants: {
      variant: {
        primary: "bg-button-primary-bg text-button-primary-text not-aria-disabled:hover:bg-button-primary-bg-hover not-aria-disabled:active:bg-button-primary-bg-active",
        secondary: "border border-default bg-surface text-primary not-aria-disabled:hover:bg-hover not-aria-disabled:active:bg-active",
        ghost: "text-secondary not-aria-disabled:hover:bg-hover not-aria-disabled:hover:text-primary not-aria-disabled:active:bg-active",
        danger: "bg-status-danger text-status-on-danger not-aria-disabled:hover:bg-status-danger-hover",
      },
      size: {
        sm: "h-control-sm gap-1.5 px-2.5 text-label font-medium",
        md: "h-control-md gap-2 px-3.5 text-body font-medium",
        lg: "h-control-lg gap-2 px-5 text-reading font-medium",
      },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export interface ButtonProps extends Omit<ComponentProps<"button">, "disabled">, VariantProps<typeof buttonVariants> {
  /** Render the single child element (for example a link) with button styles. */
  asChild?: boolean;
  /** Shows a spinner, blocks activation and keeps the width stable. */
  loading?: boolean;
  /**
   * Why the action is unavailable. The button stays focusable and announces the
   * reason, so nobody is left guessing at a dead control.
   */
  unavailableReason?: string | undefined;
  icon?: ReactNode;
}

export function Button({
  variant, size, asChild = false, loading = false, unavailableReason, icon, className, children, onClick, type, title, ...props
}: ButtonProps) {
  const blocked = loading || Boolean(unavailableReason);
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (blocked) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onClick?.(event);
  };
  const shared = {
    className: cn(buttonVariants({ variant, size }), className),
    "aria-disabled": blocked || undefined,
    "aria-busy": loading || undefined,
    "aria-description": unavailableReason,
    title: unavailableReason ?? title,
    onClick: handleClick,
    ...props,
  };
  if (asChild) return <Slot.Root {...shared}>{children}</Slot.Root>;
  return (
    <button type={type ?? "button"} {...shared}>
      <span className={cn("inline-flex items-center gap-[inherit]", loading && "opacity-0")}>
        {icon}
        {children}
      </span>
      {loading && (
        <span className="absolute inset-0 grid place-items-center">
          <LoaderCircle aria-hidden className="animate-spin motion-reduce:animate-none" />
        </span>
      )}
    </button>
  );
}
