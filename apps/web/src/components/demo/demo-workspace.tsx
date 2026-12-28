'use client';
import type { Recording } from '@cortex/shared/demo-recording';
import { useMemo, useReducer, type ReactNode } from 'react';
import { AnswerWorkspace } from '@/components/workspace/answer-workspace';
import { initialSelection, selectionReducer } from '@/components/workspace/selection';
import { recordingLoader, recordingView } from '@/lib/demo';

/** The answer workspace over one recording: nothing to ask, nothing to fetch. */
export function DemoWorkspace({ recording, header }: { recording: Recording; header: ReactNode }) {
  const [selection, dispatch] = useReducer(selectionReducer, initialSelection);
  const { messages, evidence } = useMemo(() => recordingView(recording), [recording]);
  const loadSource = useMemo(() => recordingLoader(recording), [recording]);
  return (
    <AnswerWorkspace
      // Names the open pane, so that the header can make room for code on a phone.
      header={<div className="group/demo contents" data-pane={selection.pane}>{header}</div>}
      messages={messages}
      evidence={evidence}
      selection={selection}
      dispatch={dispatch}
      repo={recording.repository}
      loadSource={loadSource}
      startAtTop
    />
  );
}
