'use client';
import { ArrowUp, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select, SelectOption } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { Provider } from '@/lib/use-cortex-chat';

export type ComposerProps = {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  streaming: boolean;
  /** Why nothing can be sent right now. The draft stays editable. */
  blockedReason?: string;
  provider: Provider;
  onProviderChange: (provider: Provider) => void;
};

export function Composer({ value, onChange, onSend, onStop, streaming, blockedReason, provider, onProviderChange }: ComposerProps) {
  const empty = !value.trim();
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Textarea
        aria-label="Question"
        placeholder="Ask about this repository"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (!streaming) onSend();
          }
        }}
        minRows={1}
        maxRows={8}
        className="basis-full py-1 sm:basis-0"
        // The field keeps the full row on phones; model and send sit below it.
        style={{ flexGrow: 1, minHeight: 'var(--size-control-md)' }}
      />
      <Select value={provider} onValueChange={(v) => onProviderChange(v as Provider)} aria-label="Model" className="w-36" unavailableReason={streaming ? 'Wait for the answer to finish' : undefined}>
        <SelectOption value="anthropic" label="Claude" description="Higher quality, can search the web" />
        <SelectOption value="deepseek" label="DeepSeek" description="Much cheaper" />
      </Select>
      {streaming ? (
        <Button key="stop" className="ml-auto" icon={<Square aria-hidden />} onClick={onStop}>Stop</Button>
      ) : (
        <Button key="send" variant="primary" className="ml-auto" icon={<ArrowUp aria-hidden />} onClick={onSend} unavailableReason={blockedReason ?? (empty ? 'Type a question first' : undefined)}>
          Send
        </Button>
      )}
    </div>
  );
}
