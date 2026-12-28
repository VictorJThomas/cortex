'use client';
import { ChevronDown, Plus, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export type Conversation = { id: string; title: string | null };

export function ConversationMenu({ conversations, failed, activeId, onSelect, onNew, onRetry }: {
  /** Undefined while loading. */
  conversations: Conversation[] | undefined;
  failed: boolean;
  activeId: string | undefined;
  onSelect: (id: string) => void;
  onNew: () => void;
  onRetry: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm">
          Conversations
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-1rem)]">
        <DropdownMenuItem icon={<Plus />} onSelect={onNew}>New chat</DropdownMenuItem>
        <DropdownMenuSeparator />
        {failed ? (
          <>
            <DropdownMenuLabel>Past conversations could not be loaded.</DropdownMenuLabel>
            <DropdownMenuItem icon={<RotateCw />} onSelect={(e) => { e.preventDefault(); onRetry(); }}>Try again</DropdownMenuItem>
          </>
        ) : !conversations ? (
          <DropdownMenuLabel>Loading conversations…</DropdownMenuLabel>
        ) : conversations.length === 0 ? (
          <DropdownMenuLabel>No conversations yet.</DropdownMenuLabel>
        ) : (
          <DropdownMenuRadioGroup value={activeId ?? ''} onValueChange={onSelect}>
            {conversations.map((c) => (
              <DropdownMenuRadioItem key={c.id} value={c.id} title={c.title ?? undefined}>
                <span className="min-w-0 truncate">{c.title ?? '(untitled)'}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
