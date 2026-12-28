'use client';
// Not used by any page. The old export name over the answer thread in components/workspace.
import { useReducer, type Dispatch } from 'react';
import { AnswerThread } from '@/components/workspace/answer-thread';
import { evidenceByMessage, parseEvidenceId } from '@/components/workspace/model';
import { initialSelection, selectionReducer, type SelectionAction } from '@/components/workspace/selection';
import type { ChatMessage } from '@/lib/use-cortex-chat';
import { useOpenOnGithub } from './citations';

export function ChatMessageView({ message }: { message: ChatMessage }) {
  const [selection, dispatch] = useReducer(selectionReducer, initialSelection);
  const { open } = useOpenOnGithub();

  // There is no source pane here, so selecting evidence also opens it on GitHub.
  const select: Dispatch<SelectionAction> = (action) => {
    dispatch(action);
    if (action.type !== 'evidence') return;
    const found = parseEvidenceId(action.evidenceId);
    if (found) open(found.path, action.lines?.startLine ?? found.startLine, action.lines?.endLine ?? found.endLine);
  };

  return <AnswerThread messages={[message]} evidence={evidenceByMessage([message])} selection={selection} dispatch={select} />;
}
