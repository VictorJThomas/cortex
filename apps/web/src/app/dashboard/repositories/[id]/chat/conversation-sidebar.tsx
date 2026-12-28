'use client';
// Not used by any page. The list moved from a second sidebar to the menu beside the title
// (docs/context-platform/06-ui-ux-plan.md); this keeps the old export name over that menu.
import { useRouter } from 'next/navigation';
import { listOf } from '@/lib/load';
import { useLoaded } from '@/lib/use-loaded';
import { ConversationMenu, type Conversation } from './conversation-menu';

type Props = { repositoryId: string; activeId?: string };

const pickConversations = listOf<Conversation>('conversations');

function Conversations({ repositoryId, activeId }: Props) {
  const router = useRouter();
  const chatPath = `/dashboard/repositories/${repositoryId}/chat`;
  const { result, retry } = useLoaded(`/conversations?repositoryId=${repositoryId}`, pickConversations);
  return (
    <ConversationMenu
      conversations={result?.ok ? result.data : undefined}
      failed={result?.ok === false}
      activeId={activeId}
      onSelect={(id) => router.push(`${chatPath}?conversation=${id}`, { scroll: false })}
      onNew={() => router.push(chatPath, { scroll: false })}
      onRetry={retry}
    />
  );
}

export function ConversationSidebar(props: Props) {
  // Keyed, so a newly active conversation reads the list again.
  return <Conversations key={props.activeId ?? ''} {...props} />;
}
