import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Custom theme keys must be declared, or tailwind-merge treats `text-body` and `text-primary` as rivals and drops one.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["caption", "label", "body", "reading", "title", "heading", "section", "display", "hero"],
      radius: ["mark", "badge", "item", "control", "card", "overlay"],
      shadow: ["raised", "overlay"],
      spacing: ["control-sm", "control-md", "control-lg", "row", "gutter", "section"],
    },
  },
});

export const cn = (...inputs: ClassValue[]): string => twMerge(clsx(inputs));
