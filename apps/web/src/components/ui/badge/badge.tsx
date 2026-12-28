import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../lib/cn";

export const badgeVariants = cva("inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-badge px-2 py-0.5 text-caption font-medium", {
  variants: {
    tone: {
      neutral: "bg-sunken text-secondary",
      success: "bg-status-success-subtle text-status-success-text",
      warning: "bg-status-warning-subtle text-status-warning-text",
      danger: "bg-status-danger-subtle text-status-danger-text",
      info: "bg-status-info-subtle text-status-info-text",
      accent: "bg-accent-subtle text-accent",
    },
  },
  defaultVariants: { tone: "neutral" },
});

export interface BadgeProps extends ComponentProps<"span">, VariantProps<typeof badgeVariants> {
  /** Adds a small dot before the text. Decorative: the text always carries the meaning. */
  dot?: boolean;
}

export function Badge({ tone, dot = false, className, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone }), className)} {...props}>
      {dot && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}
