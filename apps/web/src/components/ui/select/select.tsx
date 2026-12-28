"use client";

import { Check, ChevronDown } from "lucide-react";
import { Select as SelectPrimitive } from "radix-ui";
import { useId } from "react";
import type { ComponentProps, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react";
import { joinIds, useFieldControl, useFieldLabelId } from "../field/field";
import { cn } from "../lib/cn";

const sizes = { sm: "h-control-sm", md: "h-control-md", lg: "h-control-lg" } as const;

export interface SelectProps extends Omit<ComponentProps<typeof SelectPrimitive.Root>, "disabled"> {
  placeholder?: string;
  size?: keyof typeof sizes;
  invalid?: boolean;
  /**
   * Keeps the trigger focusable but stops it opening or changing value, and explains why.
   * Radix only offers a fully disabled trigger, so this is done by cancelling its events.
   */
  unavailableReason?: string | undefined;
  id?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  /** Classes for the trigger. */
  className?: string;
  children: ReactNode;
}

const stop = (event: { preventDefault(): void }) => event.preventDefault();

export function Select({
  placeholder, size = "md", invalid, unavailableReason, id, className, children,
  "aria-label": ariaLabel, "aria-describedby": describedBy, ...root
}: SelectProps) {
  const field = useFieldControl();
  const fieldLabelId = useFieldLabelId();
  const isInvalid = invalid ?? field["aria-invalid"] === true;
  const blocked = Boolean(unavailableReason);
  const block = blocked
    ? {
        onPointerDown: (e: PointerEvent) => stop(e),
        onClick: (e: MouseEvent) => stop(e),
        onKeyDown: (e: KeyboardEvent) => { if (e.key !== "Tab") stop(e); },
      }
    : {};
  return (
    <SelectPrimitive.Root {...root}>
      <SelectPrimitive.Trigger
        id={id ?? field.id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : fieldLabelId}
        aria-describedby={joinIds(describedBy, field["aria-describedby"])}
        aria-invalid={isInvalid || undefined}
        aria-required={root.required ? undefined : field["aria-required"]}
        aria-disabled={blocked || undefined}
        aria-description={unavailableReason}
        title={unavailableReason}
        className={cn(
          "flex w-full items-center justify-between gap-2 rounded-control border bg-input-bg px-3 text-start text-body text-primary",
          "transition-state focus-ring data-placeholder:text-muted",
          isInvalid ? "border-input-border-invalid" : "border-input-border",
          "aria-disabled:cursor-not-allowed aria-disabled:border-default aria-disabled:bg-sunken aria-disabled:text-secondary",
          sizes[size],
          className,
        )}
        {...block}
      >
        <span className="truncate"><SelectPrimitive.Value placeholder={placeholder} /></span>
        <SelectPrimitive.Icon className="text-muted"><ChevronDown aria-hidden className="size-4" /></SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          className="z-50 max-h-(--radix-select-content-available-height) max-w-(--radix-select-content-available-width) min-w-(--radix-select-trigger-width) overflow-hidden rounded-control border border-default bg-elevated text-primary shadow-overlay"
        >
          <SelectPrimitive.Viewport className="p-1">{children}</SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

export interface SelectOptionProps extends Omit<ComponentProps<typeof SelectPrimitive.Item>, "children"> {
  /** What the trigger shows once chosen. Keep it short. */
  label: string;
  /** Extra detail shown under the label in the list only. */
  description?: string;
}

export function SelectOption({ label, description, className, ...props }: SelectOptionProps) {
  const descriptionId = useId();
  return (
    <SelectPrimitive.Item
      aria-describedby={description ? descriptionId : undefined}
      className={cn(
        // design-lint-allow focus-removed: the highlighted option shows an inset focus-coloured outline and bg-hover
        "relative flex cursor-pointer select-none items-start gap-2 rounded-item py-1.5 ps-8 pe-3 text-body outline-none",
        "data-highlighted:bg-hover data-highlighted:outline-2 data-highlighted:-outline-offset-2 data-highlighted:outline-focus-ring data-disabled:cursor-not-allowed data-disabled:opacity-55",
        className,
      )}
      {...props}
    >
      <span className="absolute start-2 top-2 flex size-4 items-center justify-center">
        <SelectPrimitive.ItemIndicator><Check aria-hidden className="size-4" /></SelectPrimitive.ItemIndicator>
      </span>
      <span className="grid min-w-0">
        <SelectPrimitive.ItemText>{label}</SelectPrimitive.ItemText>
        {description && <span id={descriptionId} className="text-label text-secondary">{description}</span>}
      </span>
    </SelectPrimitive.Item>
  );
}

export function SelectGroup({ label, children, ...props }: Omit<ComponentProps<typeof SelectPrimitive.Group>, "children"> & { label: string; children: ReactNode }) {
  return (
    <SelectPrimitive.Group {...props}>
      <SelectPrimitive.Label className="px-2 py-1.5 text-caption font-medium text-secondary">{label}</SelectPrimitive.Label>
      {children}
    </SelectPrimitive.Group>
  );
}
