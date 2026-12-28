'use client';
// The one layout for signed-in chat and the public demo. Presentational: messages,
// evidence, selection and the source loader all come in as props.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type ReactNode } from 'react';
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/components/ui/lib/cn';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { matchCitations, type Evidence } from '@/lib/evidence';
import type { ChatMessage } from '@/lib/use-cortex-chat';
import { AnswerThread } from './answer-thread';
import { EvidenceMap } from './evidence-map';
import {
  announcement, answerStatus, citedIds, evidenceKnown, isPending, latestAnswerId, mapItems, missingEvidence,
  parseEvidenceId, stepItemIds,
  type AnswerStatus, type RepoRef, type SourceLoader,
} from './model';
import type { Pane, Selection, SelectionAction } from './selection';
import { SourcePane } from './source-pane';

export type AnswerWorkspaceProps = {
  messages: ChatMessage[];
  /** By assistant message id. */
  evidence: Record<string, Evidence[]>;
  selection: Selection;
  dispatch: Dispatch<SelectionAction>;
  repo: RepoRef | null;
  loadSource: SourceLoader;
  /** The title row. It holds the page heading. */
  header: ReactNode;
  /** History is on its way. */
  loading?: boolean;
  /** Replaces the empty thread. */
  empty?: ReactNode;
  /** Below the last answer: a failed request, the daily cap. */
  notice?: ReactNode;
  /** Omit where nothing can be asked. */
  composer?: ReactNode;
  /** Keep it stable: it is a prop of every memoized answer. */
  onAskAgain?: (question: string) => void;
  /** Open on the question, not at the end of the thread: for answers that are read, not watched. */
  startAtTop?: boolean;
};

const PHONE = '(max-width: 767.98px)';
function subscribePhone(onChange: () => void) {
  const query = window.matchMedia(PHONE);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}
const useIsPhone = () => useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches, () => false);

const NONE: Evidence[] = [];

const MAP_EMPTY: Record<AnswerStatus, string> = {
  streaming: 'Evidence appears here as the agent searches.',
  stopped: 'This answer was stopped, so its evidence was not saved.',
  failed: 'This answer failed before it finished, so its evidence was not saved.',
  dropped: 'The connection was lost before this answer finished.',
  unfinished: 'This answer ended before it finished, and had no results by then.',
  'search-failed': 'Searching the repository failed.',
  'no-search': 'This answer did not search the repository.',
  'no-results': 'The search returned no results.',
  ok: '',
};

export function AnswerWorkspace({
  messages, evidence, selection, dispatch, repo, loadSource, header, loading = false, empty, notice, composer, onAskAgain, startAtTop = false,
}: AnswerWorkspaceProps) {
  const isPhone = useIsPhone();
  // Wide screens always show the answer beside one evidence tab.
  const tab: Pane = isPhone ? selection.pane : selection.pane === 'source' ? 'source' : 'map';

  const answerId = messages.some((m) => m.id === selection.answerId) ? selection.answerId : latestAnswerId(messages);
  const answerIndex = messages.findIndex((m) => m.id === answerId);
  const answer = messages[answerIndex];
  const question = messages.slice(0, answerIndex).findLast((m) => m.role === 'user')?.content;
  const own = (answerId && evidence[answerId]) || NONE;
  const known = !answer || evidenceKnown(answer);
  const citations = matchCitations(answer?.content ?? '', own);
  // Without the evidence, a citation says nothing about what was retrieved.
  const items = mapItems(own, known ? citations : []);
  // Nothing selected: the map follows the latest answer, which may be off screen.
  const following = answerId !== selection.answerId && messages.filter((m) => m.role === 'assistant').length > 1;
  const label = question && `${following ? 'Latest answer:' : 'Evidence for'} “${question}”`;
  const selectedId = answerId === selection.answerId ? selection.evidenceId : null;
  const step = answer?.toolCalls?.find((c) => c.toolUseId === selection.stepId);

  const parsed = selectedId ? parseEvidenceId(selectedId) : null;
  const target = parsed && { path: parsed.path, ...(selection.lines ?? { startLine: parsed.startLine, endLine: parsed.endLine }) };

  const selected = own.find((e) => e.id === selectedId) ?? null;

  // The live region stays mounted and changes once when an answer starts and ends.
  const streamingId = messages.find(isPending)?.id ?? null;
  const [live, setLive] = useState(() => ({ id: streamingId, text: announcement(null, messages) }));
  if (live.id !== streamingId) setLive({ id: streamingId, text: announcement(live.id, messages) });

  const thread = useRef<HTMLDivElement>(null);
  const stick = useRef(!startAtTop);
  const mapPanel = useRef<HTMLDivElement>(null);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const previous = useRef(selection);
  // Set when the tabs changed the pane: their focus stays where it is.
  const byTab = useRef(false);

  useEffect(() => {
    if (stick.current) thread.current?.scrollTo({ top: thread.current.scrollHeight });
  }, [messages, notice]);

  // Keep the three places in view and move focus when the pane it was in goes away.
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = selection;
    const fromTabs = byTab.current;
    byTab.current = false;
    if (fromTabs || before === selection || selection.evidenceId === null) return;
    const opened = selection.pane === 'source' && (before.pane !== 'source' || before.evidenceId !== selection.evidenceId);
    if (!opened) return;
    if (isPhone) backButton.current?.focus();
    else if (selection.from === 'map') {
      sourceHeading.current?.focus();
      thread.current?.querySelector(`[data-answer="${selection.answerId}"] [aria-pressed=true]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [selection, isPhone]);

  useEffect(() => {
    if (tab === 'map') mapPanel.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
  }, [tab, selectedId]);

  // After the pane the element lives in is shown again.
  const focusLater = useCallback((id: string | null) => {
    requestAnimationFrame(() => {
      const origin = id ? document.getElementById(id) : null;
      (origin ?? thread.current)?.focus();
    });
  }, []);

  const back = useCallback(() => {
    dispatch({ type: 'back' });
    focusLater(selection.returnFocusId);
  }, [selection, dispatch, focusLater]);

  // Wide screens have no Back button: returning to the map returns to the item.
  // On click, which Enter and Space also fire, never on the arrow keys: they stay in the tab list.
  const returnToItem = () => {
    const id = !isPhone && selection.from === 'map' ? selection.returnFocusId : null;
    if (id) requestAnimationFrame(() => document.getElementById(id)?.focus());
  };

  const tabs = (
    <TabsList aria-label={isPhone ? 'Workspace' : 'Evidence'} className="shrink-0 flex-wrap px-2">
      {isPhone && <TabsTrigger value="answer" className="flex-1 justify-center">Answer</TabsTrigger>}
      <TabsTrigger value="map" count={items.length || undefined} onClick={returnToItem} className="max-md:flex-1 max-md:justify-center">
        {isPhone && following ? 'Latest map' : 'Map'}
      </TabsTrigger>
      <TabsTrigger value="source" className="max-md:flex-1 max-md:justify-center">Source</TabsTrigger>
    </TabsList>
  );
  const panel = 'mt-0 min-h-0 flex-1 flex-col data-[state=active]:flex data-[state=inactive]:hidden';

  return (
    <div data-fill className="flex h-full min-h-0 flex-col">
      {header}
      <p role="status" className="sr-only">{live.text}</p>
      <Tabs value={tab} onValueChange={(v) => {
        byTab.current = true;
        dispatch({ type: 'pane', pane: v as Pane });
      }} className="flex min-h-0 flex-1 flex-col bg-surface xl:flex-row">
        {isPhone && tabs}
        <TabsContent
          value="answer"
          forceMount
          asChild
          className={cn('mt-0 flex min-h-0 min-w-0 flex-1 flex-col xl:basis-0', selection.pane !== 'answer' && 'max-md:hidden')}
        >
          <section
            {...(isPhone ? {} : { role: 'region', 'aria-label': 'Answer', 'aria-labelledby': undefined, tabIndex: -1 })}
          >
            <div
              ref={thread}
              tabIndex={0}
              role="group"
              aria-label="Conversation"
              onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
              }}
              className="focus-ring-inset relative min-h-0 flex-1 overflow-y-auto"
            >
              <div className="mx-auto flex max-w-2xl flex-col gap-5 px-4 py-6 md:px-6">
                {loading ? (
                  <SkeletonGroup label="Loading the conversation" className="flex flex-col gap-3">
                    <Skeleton shape="text" className="h-5 w-3/5" />
                    <Skeleton shape="text" className="mt-3 w-28" />
                    {['w-full', 'w-11/12', 'w-full', 'w-2/3'].map((w, i) => <Skeleton key={i} shape="text" className={w} />)}
                  </SkeletonGroup>
                ) : messages.length === 0 ? (
                  empty
                ) : (
                  <AnswerThread messages={messages} evidence={evidence} selection={selection} dispatch={dispatch} onAskAgain={onAskAgain} />
                )}
                {notice}
              </div>
            </div>
            {composer && (
              <div className="shrink-0 border-t border-subtle px-4 py-3 md:px-6">
                <div className="mx-auto max-w-2xl">{composer}</div>
              </div>
            )}
          </section>
        </TabsContent>

        <div className={cn('flex min-h-0 min-w-0 flex-col border-subtle md:flex-1 md:border-t xl:basis-0 xl:border-t-0 xl:border-l', selection.pane === 'answer' ? 'max-md:hidden' : 'max-md:flex-1')}>
          {!isPhone && tabs}
          <TabsContent ref={mapPanel} value="map" forceMount className={panel}>
            <div tabIndex={0} role="group" aria-label="Evidence map" className="focus-ring-inset relative min-h-0 flex-1 overflow-y-auto px-2 py-3">
              {loading ? (
                <SkeletonGroup label="Loading the evidence" className="flex flex-col gap-3 px-2">
                  {['w-1/2', 'w-3/4', 'w-2/3', 'w-2/5', 'w-3/5'].map((w, i) => <Skeleton key={i} shape="text" className={w} />)}
                </SkeletonGroup>
              ) : (
                <>
                  {label && <p className="mb-3 truncate px-2 text-caption text-muted" title={question}>{label}</p>}
                  {items.length ? (
                  <EvidenceMap
                    key={answerId}
                    evidence={items}
                    citedIds={citedIds(citations)}
                    selectedId={selectedId}
                    stepIds={new Set(step ? stepItemIds(step) : [])}
                    onSelect={(evidenceId, elementId) =>
                      dispatch({ type: 'evidence', answerId: answerId!, evidenceId, from: 'map', returnFocusId: elementId })}
                  />
                  ) : (
                    <EmptyState
                      media={null}
                      title="No evidence"
                      description={answer ? MAP_EMPTY[answerStatus(answer, own)] : 'Evidence appears here when you ask a question.'}
                    />
                  )}
                </>
              )}
            </div>
          </TabsContent>
          <TabsContent value="source" forceMount className={panel}>
            <SourcePane
              target={target}
              evidence={selected}
              missing={!selectedId || selected || !answer ? undefined : missingEvidence(answer)}
              repo={repo}
              loadSource={loadSource}
              visible={tab === 'source'}
              headingRef={sourceHeading}
              back={{ label: selection.from === 'map' ? 'Back to map' : 'Back to answer', onBack: back }}
              backRef={backButton}
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
