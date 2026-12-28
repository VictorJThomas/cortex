"use client";

import { useId } from "react";
import type { ComponentProps, CSSProperties } from "react";
import { joinIds, useFieldControl } from "../field/field";
import { cn } from "../lib/cn";

export interface TextareaProps extends Omit<ComponentProps<"textarea">, "disabled" | "rows"> {
  invalid?: boolean;
  /** Height in lines when empty. */
  minRows?: number;
  /** Where growth stops and the field scrolls. */
  maxRows?: number;
  unavailableReason?: string | undefined;
}

// Padding (0.5rem x2) plus border (1px x2), so rows count text lines.
const rowsToHeight = (rows: number) => `calc(${rows}lh + 1rem + 2px)`;

export function Textarea({
  invalid, minRows = 3, maxRows = 12, unavailableReason, className, id, readOnly, title, style,
  "aria-describedby": describedBy, "aria-invalid": ariaInvalid, ...props
}: TextareaProps) {
  const field = useFieldControl();
  const reasonId = useId();
  const isInvalid = invalid ?? (ariaInvalid === true || ariaInvalid === "true" || field["aria-invalid"] === true);
  const sizing: CSSProperties = { minHeight: rowsToHeight(minRows), maxHeight: rowsToHeight(maxRows), ...style };
  const area = (
    <textarea
      id={id ?? field.id}
      rows={minRows}
      readOnly={readOnly || Boolean(unavailableReason)}
      aria-disabled={unavailableReason ? true : undefined}
      aria-invalid={isInvalid || undefined}
      aria-required={props.required ? undefined : field["aria-required"]}
      aria-describedby={joinIds(describedBy, field["aria-describedby"], unavailableReason ? reasonId : undefined)}
      title={unavailableReason ?? title}
      style={sizing}
      className={cn(
        "field-sizing-content block w-full resize-none overflow-y-auto rounded-item border bg-input-bg px-3 py-2 text-body text-primary",
        "transition-state focus-ring placeholder:text-muted",
        isInvalid ? "border-input-border-invalid" : "border-input-border",
        "read-only:cursor-default aria-disabled:cursor-not-allowed aria-disabled:border-default aria-disabled:bg-sunken aria-disabled:text-secondary",
        className,
      )}
      {...props}
    />
  );
  if (!unavailableReason) return area;
  return <>{area}<span id={reasonId} className="sr-only">{unavailableReason}</span></>;
}
