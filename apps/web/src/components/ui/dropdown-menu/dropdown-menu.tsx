"use client";

import { Check, ChevronRight, Circle } from "lucide-react";
import { DropdownMenu as MenuPrimitive } from "radix-ui";
import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "../lib/cn";

/** Non-modal by default: a menu is short-lived, so the page stays scrollable and is not hidden from assistive technology. */
export const DropdownMenu = ({ modal = false, ...props }: ComponentProps<typeof MenuPrimitive.Root>) => <MenuPrimitive.Root modal={modal} {...props} />;
export const DropdownMenuTrigger = MenuPrimitive.Trigger;
export const DropdownMenuGroup = MenuPrimitive.Group;
export const DropdownMenuRadioGroup = MenuPrimitive.RadioGroup;
export const DropdownMenuSub = MenuPrimitive.Sub;

const surface =
  // design-lint-allow focus-removed: menu content is only a programmatic focus target; items carry the visible focus
  "z-50 min-w-48 max-w-80 rounded-overlay border border-subtle bg-overlay-bg p-1 text-body text-primary shadow-overlay outline-none max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto";
const row =
  "focus-ring-inset relative flex min-h-control-sm cursor-default select-none items-center gap-2 rounded-item px-2 py-1 text-body text-primary transition-state data-[highlighted]:bg-hover data-[highlighted]:text-primary [&_svg]:size-4 [&_svg]:shrink-0";
const unavailableRow = "aria-disabled:cursor-not-allowed aria-disabled:text-muted";

export interface DropdownMenuContentProps extends ComponentProps<typeof MenuPrimitive.Content> {
  container?: HTMLElement | null | undefined;
}
export function DropdownMenuContent({ container, className, sideOffset = 6, collisionPadding = 8, ...props }: DropdownMenuContentProps) {
  return (
    <MenuPrimitive.Portal container={container}>
      <MenuPrimitive.Content data-motion="pop" sideOffset={sideOffset} collisionPadding={collisionPadding} className={cn(surface, className)} {...props} />
    </MenuPrimitive.Portal>
  );
}

export interface DropdownMenuSubContentProps extends ComponentProps<typeof MenuPrimitive.SubContent> {
  container?: HTMLElement | null | undefined;
}
export function DropdownMenuSubContent({ container, className, collisionPadding = 8, ...props }: DropdownMenuSubContentProps) {
  return (
    <MenuPrimitive.Portal container={container}>
      <MenuPrimitive.SubContent data-motion="pop" collisionPadding={collisionPadding} className={cn(surface, className)} {...props} />
    </MenuPrimitive.Portal>
  );
}

function Shortcut({ children }: { children: ReactNode }) {
  return <kbd className="ml-auto pl-4 font-sans text-caption text-muted">{children}</kbd>;
}

export interface DropdownMenuItemProps extends Omit<ComponentProps<typeof MenuPrimitive.Item>, "disabled"> {
  icon?: ReactNode;
  /** Display hint such as "Ctrl+R". It does not bind the key. */
  shortcut?: string;
  /** danger marks an action that destroys something. */
  tone?: "default" | "danger";
  /**
   * Why the item cannot be used. It stays focusable and shows the reason, instead of
   * disappearing or going dead. There is no plain disabled prop.
   */
  unavailableReason?: string | undefined;
}

export function DropdownMenuItem({
  icon, shortcut, tone = "default", unavailableReason, className, children, onSelect, textValue, ...props
}: DropdownMenuItemProps) {
  const reasonId = useId();
  return (
    <MenuPrimitive.Item
      textValue={textValue ?? (typeof children === "string" ? children : undefined)}
      aria-disabled={unavailableReason ? true : undefined}
      aria-describedby={unavailableReason ? reasonId : undefined}
      onSelect={(event) => {
        if (unavailableReason) {
          event.preventDefault();
          return;
        }
        onSelect?.(event);
      }}
      className={cn(
        row,
        unavailableRow,
        tone === "danger" && "text-status-danger-text data-[highlighted]:bg-status-danger-subtle data-[highlighted]:text-status-danger-text",
        unavailableReason && "items-start py-1.5",
        className,
      )}
      {...props}
    >
      {icon && <span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center">{icon}</span>}
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{children}</span>
        {unavailableReason && <span id={reasonId} className="text-caption text-muted">{unavailableReason}</span>}
      </span>
      {shortcut && <Shortcut>{shortcut}</Shortcut>}
    </MenuPrimitive.Item>
  );
}

export function DropdownMenuCheckboxItem({ className, children, shortcut, ...props }: ComponentProps<typeof MenuPrimitive.CheckboxItem> & { shortcut?: string }) {
  return (
    <MenuPrimitive.CheckboxItem className={cn(row, "pl-8", className)} {...props}>
      <span className="absolute left-2 inline-flex size-4 items-center justify-center">
        <MenuPrimitive.ItemIndicator><Check aria-hidden /></MenuPrimitive.ItemIndicator>
      </span>
      <span className="flex-1">{children}</span>
      {shortcut && <Shortcut>{shortcut}</Shortcut>}
    </MenuPrimitive.CheckboxItem>
  );
}

export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof MenuPrimitive.RadioItem>) {
  return (
    <MenuPrimitive.RadioItem className={cn(row, "pl-8", className)} {...props}>
      <span className="absolute left-2 inline-flex size-4 items-center justify-center">
        <MenuPrimitive.ItemIndicator><Circle aria-hidden className="size-2! fill-current" /></MenuPrimitive.ItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof MenuPrimitive.Label>) {
  return <MenuPrimitive.Label className={cn("px-2 py-1.5 text-caption font-medium text-muted", className)} {...props} />;
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof MenuPrimitive.Separator>) {
  return <MenuPrimitive.Separator className={cn("-mx-1 my-1 border-t border-subtle", className)} {...props} />;
}

export function DropdownMenuSubTrigger({ className, children, icon, ...props }: ComponentProps<typeof MenuPrimitive.SubTrigger> & { icon?: ReactNode }) {
  return (
    <MenuPrimitive.SubTrigger className={cn(row, "data-[state=open]:bg-hover", className)} {...props}>
      {icon && <span aria-hidden className="inline-flex size-4 shrink-0 items-center justify-center">{icon}</span>}
      <span className="flex-1">{children}</span>
      <ChevronRight aria-hidden className="text-muted" />
    </MenuPrimitive.SubTrigger>
  );
}
