import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../lib/cn";

const skeletonVariants = cva("block bg-active animate-pulse motion-reduce:animate-none", {
  variants: {
    shape: { text: "h-4 w-full rounded-item", block: "rounded-card", circle: "aspect-square rounded-full" },
  },
  defaultVariants: { shape: "block" },
});

export interface SkeletonProps extends ComponentProps<"div">, VariantProps<typeof skeletonVariants> {}

/** Size it with className so it matches the content it stands in for. */
export function Skeleton({ shape, className, ...props }: SkeletonProps) {
  return <div aria-hidden className={cn(skeletonVariants({ shape }), className)} {...props} />;
}

export interface SkeletonGroupProps extends ComponentProps<"div"> {
  /** The one message assistive technology gets for the whole group. */
  label?: string;
}

/** Wraps several Skeletons so a screen reader hears "Loading" once, not once per shape. */
export function SkeletonGroup({ label = "Loading", className, children, ...props }: SkeletonGroupProps) {
  return (
    <div role="status" className={className} {...props}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}
