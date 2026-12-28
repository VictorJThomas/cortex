"use client";

import type { ComponentProps } from "react";
import { Button } from "../button/button";
import { cn } from "../lib/cn";

const squares = { sm: "w-control-sm", md: "w-control-md", lg: "w-control-lg" } as const;

export interface IconButtonProps extends Omit<ComponentProps<typeof Button>, "variant" | "icon" | "asChild" | "aria-label" | "children"> {
  /** What the button does. Becomes the accessible name and the tooltip. */
  label: string;
  variant?: "secondary" | "ghost";
  /** Toggle state. Leave undefined for a plain action. */
  pressed?: boolean | undefined;
  /** One icon element, marked aria-hidden. */
  children: ComponentProps<typeof Button>["children"];
}

export function IconButton({ label, variant = "ghost", size = "md", pressed, className, children, title, ...props }: IconButtonProps) {
  return (
    <Button
      variant={variant}
      size={size}
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      className={cn("min-h-6 min-w-6 px-0", squares[size ?? "md"], pressed && "bg-selected text-primary", className)}
      {...props}
    >
      {children}
    </Button>
  );
}
