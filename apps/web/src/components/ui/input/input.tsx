"use client";

import { useId } from "react";
import type { ComponentProps, ReactNode } from "react";
import { joinIds, useFieldControl } from "../field/field";
import { cn } from "../lib/cn";

const sizes = { sm: "h-control-sm", md: "h-control-md", lg: "h-control-lg" } as const;

export interface InputProps extends Omit<ComponentProps<"input">, "size" | "disabled"> {
  size?: keyof typeof sizes;
  /** Marks the input invalid. Inside a Field this follows the Field error. */
  invalid?: boolean;
  /** Right-aligns and uses tabular figures, for amounts and quantities. */
  numeric?: boolean;
  /** Non-interactive content before the text, such as an icon or a currency symbol. */
  leading?: ReactNode;
  trailing?: ReactNode;
  /** Makes the input read-only, keeps it focusable and explains why. There is no plain disabled prop. */
  unavailableReason?: string | undefined;
  /** Classes for the bordered wrapper, which owns width and layout. */
  className?: string | undefined;
}

export function Input({
  size = "md", invalid, numeric = false, leading, trailing, unavailableReason, className, id, readOnly, title,
  "aria-describedby": describedBy, "aria-invalid": ariaInvalid, ...props
}: InputProps) {
  const field = useFieldControl();
  const reasonId = useId();
  const isInvalid = invalid ?? (ariaInvalid === true || ariaInvalid === "true" || field["aria-invalid"] === true);
  return (
    <div
      className={cn(
        "flex w-full items-center rounded-control border bg-input-bg text-body text-primary transition-state",
        "has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-focus-ring",
        isInvalid ? "border-input-border-invalid" : "border-input-border",
        "has-[[aria-disabled=true]]:cursor-not-allowed has-[[aria-disabled=true]]:border-default has-[[aria-disabled=true]]:bg-sunken has-[[aria-disabled=true]]:text-secondary",
        sizes[size],
        className,
      )}
    >
      {leading && <span className="flex ps-3 text-muted [&_svg]:size-4">{leading}</span>}
      <input
        id={id ?? field.id}
        readOnly={readOnly || Boolean(unavailableReason)}
        aria-disabled={unavailableReason ? true : undefined}
        aria-invalid={isInvalid || undefined}
        aria-required={props.required ? undefined : field["aria-required"]}
        aria-describedby={joinIds(describedBy, field["aria-describedby"], unavailableReason ? reasonId : undefined)}
        title={unavailableReason ?? title}
        className={cn(
          // design-lint-allow focus-removed: the wrapper shows the shared ring through has-[input:focus-visible]
          "h-full min-w-0 flex-1 bg-transparent px-3 text-inherit outline-none placeholder:text-muted",
          "read-only:cursor-default aria-disabled:cursor-not-allowed",
          numeric && "text-end tabular-nums",
        )}
        {...props}
      />
      {unavailableReason && <span id={reasonId} className="sr-only">{unavailableReason}</span>}
      {trailing && <span className="flex pe-3 text-muted [&_svg]:size-4">{trailing}</span>}
    </div>
  );
}
