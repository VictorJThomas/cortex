"use client";

import { CircleAlert } from "lucide-react";
import { createContext, use, useId } from "react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn";

interface FieldState { id: string; labelId: string; describedBy: string | undefined; invalid: boolean; required: boolean }
const FieldContext = createContext<FieldState | null>(null);

export interface FieldControlProps {
  id: string | undefined;
  "aria-describedby": string | undefined;
  "aria-invalid": true | undefined;
  "aria-required": true | undefined;
}

/** Wiring a control must spread or merge. Outside a Field every value is undefined. */
export function useFieldControl(): FieldControlProps {
  const field = use(FieldContext);
  return {
    id: field?.id,
    "aria-describedby": field?.describedBy,
    "aria-invalid": field?.invalid ? true : undefined,
    "aria-required": field?.required ? true : undefined,
  };
}

/** For controls a label cannot target with htmlFor, such as a radio group, which are named with aria-labelledby. */
export function useFieldLabelId(): string | undefined {
  return use(FieldContext)?.labelId;
}

/** Joins ids for aria-describedby, skipping empty parts. */
export const joinIds = (...ids: (string | undefined)[]): string | undefined => ids.filter(Boolean).join(" ") || undefined;

export interface FieldProps extends Omit<ComponentProps<"div">, "children"> {
  label: ReactNode;
  description?: ReactNode;
  /** Error text. Setting it marks the control invalid and announces the message. */
  error?: ReactNode;
  required?: boolean;
  /** Shows "(optional)". Use when most fields in the form are required. */
  optional?: boolean;
  /** The single control to wire. Hidden labels are not supported: the label is always visible. */
  children: ReactNode;
}

export function Field({ label, description, error, required = false, optional = false, className, children, ...props }: FieldProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = description ? `${id}-description` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const state: FieldState = {
    id, labelId, describedBy: joinIds(descriptionId, errorId), invalid: Boolean(error), required,
  };
  return (
    <FieldContext value={state}>
      <div className={cn("grid grid-cols-1 gap-1.5", className)} {...props}>
        <label id={labelId} htmlFor={id} className="text-label font-medium text-primary">
          {label}
          {required && <span aria-hidden className="ms-0.5 text-status-danger-text">*</span>}
          {optional && !required && <>{" "}<span className="font-regular text-muted">(optional)</span></>}
        </label>
        {description && <p id={descriptionId} className="text-label text-secondary">{description}</p>}
        {children}
        {/* Persistent, so an error added later is announced; one present on first render is only read as a description. */}
        <div aria-live="polite">
          {error && (
            <p id={errorId} className="flex items-start gap-1.5 text-label text-status-danger-text">
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>{error}</span>
            </p>
          )}
        </div>
      </div>
    </FieldContext>
  );
}
