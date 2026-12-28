/**
 * What the reader has selected. One state for the answer, the map and the source,
 * so the three cannot drift apart.
 */
export type Pane = 'answer' | 'map' | 'source';

export type Selection = {
  /** The answer whose evidence is shown; null follows the latest one. */
  answerId: string | null;
  evidenceId: string | null;
  /** The lines a citation named, when they are narrower than the evidence. */
  lines: { startLine: number; endLine: number } | null;
  stepId: string | null;
  /** The open tab. Wide screens always show the answer and read this as map or source. */
  pane: Pane;
  /** Where "Back" returns to, and which element gets focus there. */
  from: 'answer' | 'map';
  returnFocusId: string | null;
};

export type SelectionAction =
  | { type: 'evidence'; answerId: string; evidenceId: string; from: 'answer' | 'map'; returnFocusId?: string; lines?: Selection['lines'] }
  | { type: 'step'; answerId: string; stepId: string }
  | { type: 'pane'; pane: Pane }
  | { type: 'back' }
  | { type: 'reset' };

export const initialSelection: Selection = {
  answerId: null, evidenceId: null, lines: null, stepId: null, pane: 'answer', from: 'answer', returnFocusId: null,
};

export function selectionReducer(state: Selection, action: SelectionAction): Selection {
  switch (action.type) {
    case 'evidence':
      return {
        answerId: action.answerId,
        evidenceId: action.evidenceId,
        lines: action.lines ?? null,
        stepId: state.answerId === action.answerId ? state.stepId : null,
        pane: 'source',
        from: action.from,
        returnFocusId: action.returnFocusId ?? null,
      };
    case 'step': {
      const same = state.answerId === action.answerId;
      return {
        ...state,
        answerId: action.answerId,
        evidenceId: same ? state.evidenceId : null,
        lines: same ? state.lines : null,
        stepId: same && state.stepId === action.stepId ? null : action.stepId,
        // The map item focus came from belongs to the other answer.
        returnFocusId: same ? state.returnFocusId : null,
        // Steps live in the answer. Wide screens then show the map, which highlights the results.
        pane: 'answer',
      };
    }
    case 'pane':
      return { ...state, pane: action.pane };
    case 'back':
      return { ...state, pane: state.from };
    case 'reset':
      return initialSelection;
  }
}
