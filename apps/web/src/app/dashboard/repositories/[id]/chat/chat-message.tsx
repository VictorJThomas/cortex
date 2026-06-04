'use client';
import { useState } from 'react';
import type { ChatMessage, ToolCall, MessageUsage } from '@/lib/use-cortex-chat';
import { AnswerWithCitations } from './citations';
import { computeCost, formatCost, pricingModelFor } from '@/lib/pricing';

export function ChatMessageView({ message }: { message: ChatMessage }) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="bg-black text-white px-4 py-2 rounded-2xl rounded-br-sm max-w-[80%] whitespace-pre-wrap">
          {message.content}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {message.toolCalls && message.toolCalls.length > 0 && (
        <div className="space-y-1.5">
          {message.toolCalls.map((tc) => <ToolCallCard key={tc.toolUseId} call={tc} />)}
        </div>
      )}
      {message.content && <AnswerWithCitations text={message.content} />}
      {message.streaming && !message.content && (
        <div className="text-gray-400 text-sm animate-pulse">Thinking…</div>
      )}
      {!message.streaming && message.usage && <CostFooter usage={message.usage} model={message.model} />}
    </div>
  );
}

const MODEL_LABEL: Record<string, string> = {
  'claude-sonnet-4-6': 'Claude',
  'deepseek-v4-flash': 'DeepSeek',
};

function CostFooter({ usage, model }: { usage: MessageUsage; model?: string }) {
  const pricingModel = pricingModelFor(model);
  const cost = computeCost(usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, pricingModel);
  const totalIn = usage.inputTokens + usage.cacheReadTokens;
  const cachePct = totalIn > 0 ? Math.round((usage.cacheReadTokens / totalIn) * 100) : 0;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-400 pt-1">
      {model && <span>{MODEL_LABEL[pricingModel] ?? pricingModel}</span>}
      <span>{formatCost(cost)}</span>
      {usage.latencyMs > 0 && <span>{(usage.latencyMs / 1000).toFixed(1)}s</span>}
      {usage.iterations > 0 && <span>{usage.iterations} {usage.iterations === 1 ? 'turn' : 'turns'}</span>}
      {cachePct > 0 && <span>{cachePct}% cached</span>}
    </div>
  );
}

function ToolCallCard({ call }: { call: ToolCall }) {
  const [expanded, setExpanded] = useState(false);
  const label = toolLabel(call);
  const icon = call.status === 'running' ? '◐' : call.status === 'error' ? '✕' : '✓';
  const iconColor =
    call.status === 'running' ? 'text-blue-500 animate-spin-slow' :
    call.status === 'error' ? 'text-red-500' : 'text-green-600';

  return (
    <div className="border rounded-lg text-sm">
      <button onClick={() => setExpanded(!expanded)} className="w-full flex items-center gap-2 px-3 py-2 text-left">
        <span className={iconColor}>{icon}</span>
        <span className="text-gray-700">{label}</span>
        {call.latencyMs != null && <span className="text-gray-400 text-xs ml-auto">{call.latencyMs}ms</span>}
      </button>
      {expanded && call.summary && (
        <div className="px-3 pb-2 text-xs text-gray-500 border-t">
          <ToolSummaryDetail summary={call.summary} input={call.input} />
        </div>
      )}
    </div>
  );
}

function toolLabel(call: ToolCall): string {
  const s = call.summary;
  if (call.status === 'running' || !s) {
    switch (call.toolName) {
      case 'search_codebase': return `Searching codebase: "${(call.input as any)?.query ?? ''}"`;
      case 'read_file': return `Reading ${(call.input as any)?.filePath ?? (call.input as any)?.file_path ?? 'file'}`;
      case 'list_directory': return `Listing ${(call.input as any)?.directory || 'root'}`;
      case 'search_github_issues': return `Searching issues: "${(call.input as any)?.query ?? ''}"`;
      case 'web_search': return `Web search: "${(call.input as any)?.query ?? ''}"`;
      default: return `Running ${call.toolName}`;
    }
  }
  switch (s.kind) {
    case 'search': return `Searched codebase · ${s.resultCount} results`;
    case 'read_file': return `Read ${s.filePath} (lines ${s.lineRange[0]}–${s.lineRange[1]})`;
    case 'list_directory': return `Listed ${s.directory} · ${s.entryCount} entries`;
    case 'github_issues': return `Searched issues · ${s.issueCount} found`;
    case 'web_search': return `Web search: "${s.query}"`;
    default: return s.text;
  }
}

function ToolSummaryDetail({ summary, input }: { summary: any; input: unknown }) {
  if (summary?.kind === 'search') {
    return (
      <div className="pt-2 space-y-1">
        <div>Query: <code>{summary.query}</code></div>
        {summary.topFiles?.length > 0 && (
          <>
            <div className="mt-1">Top files:</div>
            <ul className="list-disc list-inside">
              {summary.topFiles.map((f: string) => <li key={f}><code>{f}</code></li>)}
            </ul>
          </>
        )}
      </div>
    );
  }
  return <pre className="whitespace-pre-wrap pt-2">{JSON.stringify({ summary, input }, null, 2)}</pre>;
}
