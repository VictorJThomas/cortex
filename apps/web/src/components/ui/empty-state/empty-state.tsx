import { Inbox, SearchX, TriangleAlert } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn";

const variants = {
  "first-use": { icon: <Inbox aria-hidden />, tone: "text-muted" },
  "no-results": { icon: <SearchX aria-hidden />, tone: "text-muted" },
  error: { icon: <TriangleAlert aria-hidden />, tone: "text-status-danger-text" },
} as const;

export interface EmptyStateProps extends Omit<ComponentProps<"div">, "title"> {
  /**
   * first-use: nothing exists yet, so say what this place is for and offer the first step.
   * no-results: something exists but the query or filters hide it, so offer to clear them.
   * error: loading failed, so say what happened and offer retry.
   */
  variant?: keyof typeof variants;
  title: string;
  description?: ReactNode;
  /** Replaces the default icon. Pass null for none. */
  media?: ReactNode;
  /** One primary action first, then at most one secondary. */
  actions?: ReactNode;
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
}

export function EmptyState({
  variant = "first-use", title, description, media, actions, headingLevel = 2, className, ...props
}: EmptyStateProps) {
  const Heading = `h${headingLevel}` as const;
  const config = variants[variant];
  const visual = media === undefined ? config.icon : media;
  return (
    <div data-variant={variant} className={cn("mx-auto flex max-w-md flex-col items-center gap-3 px-6 py-12 text-center", className)} {...props}>
      {visual && <div className={cn("mb-1 [&_svg]:size-8", config.tone)}>{visual}</div>}
      <Heading className="text-title text-primary">{title}</Heading>
      {description && <p className="text-body text-secondary">{description}</p>}
      {actions && <div className="mt-2 flex flex-wrap items-center justify-center gap-3">{actions}</div>}
    </div>
  );
}
