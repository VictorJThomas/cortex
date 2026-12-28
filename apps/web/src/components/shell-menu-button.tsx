'use client';

import type { ComponentType, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/components/ui/lib/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/** A menu trigger in the navigation column: icon and text, or icon and tooltip in the rail. */
export function ShellMenuButton({ rail, label, text, icon, trigger: Trigger, menuOpen, busy }: {
  rail: boolean;
  label: string;
  text: string;
  icon: ReactNode;
  trigger: ComponentType<{ asChild: boolean; children: ReactNode }>;
  /** The tooltip would cover the open menu. */
  menuOpen: boolean;
  busy?: boolean;
}) {
  const button = (
    <Trigger asChild>
      <Button
        variant="ghost"
        loading={busy}
        className={cn('w-full px-2 [&>span]:min-w-0', rail ? 'justify-center xl:justify-start' : 'justify-start')}
      >
        {icon}
        <span className="sr-only">{label}: </span>
        <span className={cn('min-w-0 truncate', rail && 'sr-only xl:not-sr-only xl:truncate')}>{text}</span>
      </Button>
    </Trigger>
  );
  if (!rail) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      {!menuOpen && <TooltipContent side="right" className="xl:hidden">{label}: {text}</TooltipContent>}
    </Tooltip>
  );
}
