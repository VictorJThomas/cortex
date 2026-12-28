"use client";

import { Tabs as TabsPrimitive } from "radix-ui";
import { createContext, useContext, type ComponentProps } from "react";
import { cn } from "../lib/cn";

type Variant = "underline" | "pill";
const VariantContext = createContext<Variant>("underline");

export const Tabs = TabsPrimitive.Root;
export const TabsContent = ({ className, ...props }: ComponentProps<typeof TabsPrimitive.Content>) => (
  <TabsPrimitive.Content className={cn("focus-ring mt-4", className)} {...props} />
);

export interface TabsListProps extends ComponentProps<typeof TabsPrimitive.List> {
  variant?: Variant;
}

/** Scrolls horizontally when tabs do not fit. Triggers use inset focus rings so the scroll box never clips them. */
export function TabsList({ variant = "underline", className, ...props }: TabsListProps) {
  return (
    <VariantContext value={variant}>
      <TabsPrimitive.List
        className={cn(
          "flex max-w-full overflow-x-auto",
          variant === "underline" ? "border-b border-subtle" : "w-fit gap-1 rounded-control bg-sunken p-1",
          className,
        )}
        {...props}
      />
    </VariantContext>
  );
}

export interface TabsTriggerProps extends ComponentProps<typeof TabsPrimitive.Trigger> {
  /** Small tally shown after the label, for example open items. */
  count?: number;
}

export function TabsTrigger({ count, className, children, ...props }: TabsTriggerProps) {
  const variant = useContext(VariantContext);
  return (
    <TabsPrimitive.Trigger
      className={cn(
        "focus-ring-inset transition-state inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-3 text-body font-medium text-secondary hover:text-primary data-[state=active]:text-primary",
        variant === "underline"
          ? "h-control-md border-b-2 border-transparent data-[state=active]:border-accent-interactive"
          : "h-control-sm rounded-item data-[state=active]:bg-surface data-[state=active]:shadow-raised",
        className,
      )}
      {...props}
    >
      {children}
      {count !== undefined && (
        <>{" "}<span className="rounded-badge bg-sunken px-1.5 text-caption tabular-nums text-secondary">{count}</span></>
      )}
    </TabsPrimitive.Trigger>
  );
}
