'use client';
// The data side of the answer workspace: streaming, resume, history and fetches.
// Everything on screen below the title row is components/workspace.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useParams, useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { Breadcrumb } from '@/components/breadcrumb';
import { IngestionProgress } from '@/components/ingestion-progress';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { AnswerWorkspace } from '@/components/workspace/answer-workspace';
import { Composer } from '@/components/workspace/composer';
import { evidenceByMessage, savedInterruption, savedReason, type SourceFile, type SourceLoader } from '@/components/workspace/model';
import { initialSelection, selectionReducer } from '@/components/workspace/selection';
import { apiFetch } from '@/lib/api';
import { canSend, type LoadedHistory } from '@/lib/chat-events';
import { toolCallsFromTrace } from '@/lib/evidence';
import { fileError } from '@/lib/repository';
import { useCortexChat, type ChatMessage, type Provider } from '@/lib/use-cortex-chat';
import { ConversationMenu, type Conversation } from './conversation-menu';

// A row from GET /conversations/:id (messages table).
type ApiMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status: 'complete' | 'streaming' | 'error';
  model: string | null;
  trace: unknown;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  iterations: number | null;
  latencyMs: number | null;
};

type Repository = { githubFullName: string; defaultBranch: string | null; status: string };

/** Provider errors arrive as a JSON body; show the sentence inside it. */
function errorText(message: string): string {
  const sentence = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(message)?.[1];
  return sentence ? `The answer could not be completed: ${sentence}` : message;
}

function toChatMessage(m: ApiMessage): ChatMessage {
  const assistant = m.role === 'assistant';
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    model: m.model ?? undefined,
    streaming: assistant && m.status === 'streaming',
    interrupted: assistant ? savedInterruption(m.status, m.trace) : undefined,
    reason: assistant ? savedReason(m.trace) : undefined,
    toolCalls: toolCallsFromTrace(m.trace),
    usage: assistant && m.inputTokens != null ? {
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens ?? 0,
      cacheReadTokens: m.cacheReadTokens ?? 0,
      cacheWriteTokens: m.cacheWriteTokens ?? 0,
      iterations: m.iterations ?? 0,
      latencyMs: m.latencyMs ?? 0,
    } : undefined,
  };
}

/** A GET through the proxy. `version` refetches without discarding what is shown. */
function useLoad<T>(path: string, version: string) {
  const [result, setResult] = useState<{ path: string; data?: T; failed?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // A late response for a previous path must not replace the current one.
    let cancelled = false;
    apiFetch(path)
      .then(async (res) => {
        if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
        const data = (await res.json()) as T;
        if (!cancelled) setResult({ path, data });
      })
      .catch(() => { if (!cancelled) setResult({ path, failed: true }); });
    return () => { cancelled = true; };
  }, [path, version, attempt]);
  const reload = useCallback(() => {
    setResult(null);
    setAttempt((n) => n + 1);
  }, []);
  const current = result?.path === path ? result : null;
  return { data: current?.data, failed: current?.failed ?? false, reload };
}

export default function ChatPage() {
  const { id } = useParams<{ id: string }>();
  const initialConv = useSearchParams().get('conversation') ?? undefined;
  const router = useRouter();
  const chatPath = `/dashboard/repositories/${id}/chat`;
  // The conversation this tab started. Its messages are already here, so loading
  // its history would clobber the live answer.
  const startedRef = useRef<string | undefined>(undefined);
  const [history, setHistory] = useState<LoadedHistory>(null);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  // What was loaded belongs to the conversation that was on screen then.
  const [seenConv, setSeenConv] = useState(initialConv);
  if (seenConv !== initialConv) {
    setSeenConv(initialConv);
    if (history?.id !== initialConv) setHistory(null);
  }

  // When a brand-new chat gets its conversation id from the server, pin it into
  // the URL immediately so a refresh lands back on the same (in-flight) turn.
  const onConversationStarted = useCallback((cid: string) => {
    startedRef.current = cid;
    // Its messages are on screen already.
    setHistory({ id: cid, attempt: historyAttempt });
    router.replace(`${chatPath}?conversation=${cid}`, { scroll: false });
  }, [chatPath, router, historyAttempt]);

  const { messages, setMessages, isStreaming, error, send, resume, retry, stop, dismissError, abandonReload, conversationId } =
    useCortexChat(id, initialConv, onConversationStarted);
  const [selection, dispatch] = useReducer(selectionReducer, initialSelection);
  const [input, setInput] = useState('');
  const [provider, setProvider] = useState<Provider>('anthropic');

  const repo = useLoad<{ repository: Repository }>(`/repositories/${id}`, '');
  const list = useLoad<{ conversations: Conversation[] }>(`/conversations?repositoryId=${id}`, `${conversationId} ${isStreaming}`);
  const repository = repo.data?.repository;

  const reloadHistory = useCallback(() => {
    startedRef.current = undefined;
    setHistoryAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (initialConv && initialConv === startedRef.current) return;
    startedRef.current = undefined;
    if (!initialConv) return;
    // Cancelled by the cleanup, so the second run of a StrictMode effect still loads.
    let cancelled = false;
    async function load(conversation: string) {
      const res = await apiFetch(`/conversations/${conversation}`);
      if (!res.ok) {
        throw new Error(res.status === 404 ? 'This conversation was not found.' : `The server answered ${res.status}.`);
      }
      const rows: ApiMessage[] = (await res.json()).messages;
      if (cancelled) return;
      const loaded = rows.map(toChatMessage);
      setMessages(loaded);
      setHistory({ id: conversation, attempt: historyAttempt });
      // If the latest answer is still being generated, reconnect to it. When it
      // finished in between, the history has it now.
      const live = loaded.find((m) => m.streaming);
      if (live && (await resume(live.id, live.id)) === 'finished' && !cancelled) reloadHistory();
    }
    load(initialConv).catch((err: unknown) => {
      if (cancelled) return;
      setHistory({ id: initialConv, attempt: historyAttempt, error: err instanceof Error ? err.message : String(err) });
      abandonReload();
    });
    return () => { cancelled = true; };
  }, [initialConv, historyAttempt, setMessages, resume, reloadHistory, abandonReload]);

  const historyError = history && history.id === initialConv ? history.error : undefined;
  const sendable = canSend(initialConv, history, historyAttempt);
  const loading = !sendable && !historyError && messages.length === 0;

  const evidence = useMemo(() => evidenceByMessage(messages), [messages]);

  const loadSource = useCallback<SourceLoader>(async (path, start) => {
    const get = (from: number) => apiFetch(`/repositories/${id}/file?path=${encodeURIComponent(path)}&start=${from}`);
    let res = await get(start);
    // A citation can name lines past the end of what was indexed.
    if (res.status === 400 && start > 1) res = await get(1);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(fileError(res.status, await res.json().catch(() => null), res.headers.get('Retry-After')));
    return (await res.json()) as SourceFile;
  }, [id]);

  const ask = useCallback((question: string) => {
    dispatch({ type: 'reset' });
    send(question, provider);
  }, [send, provider]);

  const handleSend = () => {
    if (!input.trim() || isStreaming || !sendable) return;
    ask(input);
    setInput('');
  };

  // The turn may have ended while the connection was down; then only the history has it.
  const handleRetry = () => {
    retry().then((result) => { if (result === 'finished') reloadHistory(); });
  };

  const open = (path: string) => {
    dispatch({ type: 'reset' });
    router.push(path, { scroll: false });
  };

  const header = (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 border-b border-subtle px-4 py-2 md:px-6">
      <Breadcrumb href={`/dashboard/repositories/${id}`}>{repository?.githubFullName ?? 'Repository'}</Breadcrumb>
      <h1 className="text-title">Chat</h1>
      <ConversationMenu
        conversations={list.data?.conversations}
        failed={list.failed}
        activeId={conversationId}
        onSelect={(cid) => open(`${chatPath}?conversation=${cid}`)}
        onNew={() => open(chatPath)}
        onRetry={list.reload}
      />
      {initialConv && (
        <Link href={`/dashboard/conversations/${initialConv}`} aria-label="View full trace" className="focus-ring ml-auto rounded-badge py-1 text-label text-accent hover:underline">
          <span className="max-sm:hidden">View full trace</span>
          <span className="sm:hidden">Trace</span>
        </Link>
      )}
    </div>
  );

  if (repo.failed || (repository && repository.status !== 'ready')) {
    return (
      <div data-fill className="flex h-full min-h-0 flex-col">
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto px-4">
          {repo.failed ? (
            <EmptyState variant="error" role="alert" title="This repository could not be loaded" actions={<Button onClick={repo.reload}>Try again</Button>} />
          ) : (
            <IngestionProgress repositoryId={id} onReady={repo.reload} />
          )}
        </div>
      </div>
    );
  }

  const empty = historyError ? (
    <EmptyState
      variant="error"
      role="alert"
      title="The conversation could not be loaded"
      description={historyError}
      actions={
        <>
          <Button onClick={reloadHistory}>Try again</Button>
          <Button variant="ghost" onClick={() => open(chatPath)}>New chat</Button>
        </>
      }
    />
  ) : (
    <EmptyState
      media={null}
      title="Ask about this repository"
      description="For example: “How does the router work?” or “Where is auth handled?” The answer shows the code it came from."
    />
  );

  return (
    <AnswerWorkspace
      header={header}
      messages={messages}
      evidence={evidence}
      selection={selection}
      dispatch={dispatch}
      repo={repository ? { fullName: repository.githubFullName, defaultBranch: repository.defaultBranch ?? 'main' } : null}
      loadSource={loadSource}
      loading={loading}
      empty={empty}
      onAskAgain={isStreaming || !sendable ? undefined : ask}
      notice={historyError && messages.length > 0 ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-card border border-default px-3 py-2 text-label">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-danger" />
          <p className="min-w-0 flex-1 basis-48 break-words">The conversation could not be reloaded. {historyError}</p>
          <Button size="sm" onClick={reloadHistory}>Try again</Button>
        </div>
      ) : error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-card border border-default px-3 py-2 text-label">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-danger" />
          <p className="min-w-0 flex-1 basis-48 break-words">
            {error.kind === 'cap' ? `${error.message.replace(/\.$/, '')}. It resets at midnight UTC.` : errorText(error.message)}
          </p>
          {/* A failed or unfinished answer offers "Ask again" itself. */}
          {(error.kind === 'send' || error.kind === 'stream') && !['failed', 'unfinished'].includes(messages.at(-1)?.interrupted ?? '') && (
            <Button size="sm" onClick={handleRetry}>Try again</Button>
          )}
          {/* Never a resend: the history shows whether it is running, and Stop comes back with it. */}
          {error.kind === 'unconfirmed' && (initialConv
            ? <Button size="sm" onClick={() => { dismissError(); reloadHistory(); }}>Check the conversation</Button>
            : <p className="basis-full text-secondary">Look for it under Conversations before asking again.</p>)}
        </div>
      )}
      composer={
        <Composer
          value={input}
          onChange={setInput}
          onSend={handleSend}
          onStop={stop}
          streaming={isStreaming}
          blockedReason={sendable ? undefined : historyError ? 'The conversation did not load' : 'The conversation is still loading'}
          provider={provider}
          onProviderChange={setProvider}
        />
      }
    />
  );
}
