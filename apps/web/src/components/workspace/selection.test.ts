import test from 'node:test';
import assert from 'node:assert/strict';
import { initialSelection, selectionReducer, type Selection, type SelectionAction } from './selection';

const run = (...actions: SelectionAction[]): Selection => actions.reduce(selectionReducer, initialSelection);
const cite: SelectionAction = { type: 'evidence', answerId: 'a1', evidenceId: 'src/a.ts:1-9', from: 'answer', returnFocusId: 'c1' };

test('selecting evidence opens the source and remembers where focus came from', () => {
  const s = run(cite);
  assert.equal(s.evidenceId, 'src/a.ts:1-9');
  assert.equal(s.answerId, 'a1');
  assert.equal(s.pane, 'source');
  assert.equal(s.returnFocusId, 'c1');
  assert.equal(s.lines, null);
});

test('a step in another answer forgets where focus came from', () => {
  const fromMap: SelectionAction = { type: 'evidence', answerId: 'a1', evidenceId: 'x', from: 'map', returnFocusId: 'm1' };
  assert.equal(run(fromMap, { type: 'step', answerId: 'a1', stepId: 't1' }).returnFocusId, 'm1');
  assert.equal(run(fromMap, { type: 'step', answerId: 'a2', stepId: 't1' }).returnFocusId, null);
});

test('back returns to the pane the selection came from and keeps it', () => {
  assert.deepEqual(run(cite, { type: 'back' }), { ...run(cite), pane: 'answer' });
  const fromMap = run({ type: 'evidence', answerId: 'a1', evidenceId: 'x', from: 'map', returnFocusId: 'm1' }, { type: 'back' });
  assert.equal(fromMap.pane, 'map');
});

test('a step toggles, keeps the answer pane and clears evidence of another answer', () => {
  const open = run(cite, { type: 'step', answerId: 'a1', stepId: 't1' });
  assert.equal(open.stepId, 't1');
  assert.equal(open.pane, 'answer');
  assert.equal(open.evidenceId, 'src/a.ts:1-9');
  assert.equal(selectionReducer(open, { type: 'step', answerId: 'a1', stepId: 't1' }).stepId, null);

  const other = selectionReducer(open, { type: 'step', answerId: 'a2', stepId: 't9' });
  assert.equal(other.evidenceId, null);
  assert.equal(other.stepId, 't9');
});

test('evidence of another answer drops the highlighted step', () => {
  const s = run({ type: 'step', answerId: 'a1', stepId: 't1' }, { ...cite, answerId: 'a2' } as SelectionAction);
  assert.equal(s.stepId, null);
  assert.equal(run({ type: 'step', answerId: 'a1', stepId: 't1' }, cite).stepId, 't1');
});

test('tabs change only the pane, and reset clears everything', () => {
  assert.equal(run(cite, { type: 'pane', pane: 'map' }).evidenceId, 'src/a.ts:1-9');
  assert.equal(run(cite, { type: 'pane', pane: 'map' }).pane, 'map');
  assert.deepEqual(run(cite, { type: 'reset' }), initialSelection);
});
