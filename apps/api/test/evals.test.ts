// What the run page loads for a whole run, and what it leaves for one question.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, createOwner, type TestApp, type Owner } from './setup';

let t: TestApp;
let a: Owner;

before(async () => {
  t = await startTestApp();
  a = await createOwner(t, 'eval-owner');
  await t.db.update(t.schema.evalResults)
    .set({ trace: [{ type: 'final_answer', content: 'x'.repeat(10_000) }], retrievalMetrics: { mrr: 1 } })
    .where(t.schema.eq(t.schema.evalResults.id, a.resultId));
});
after(async () => { await t?.close(); });

const get = (path: string) => t.app.request(path, { headers: { Cookie: a.cookie } });

describe('eval run detail', () => {
  it('lists the questions without their answers and traces', async () => {
    const res = await get(`/evals/runs/${a.runId}`);
    assert.equal(res.status, 200);
    const { results, repository } = (await res.json()) as {
      results: { result: object; example: object }[];
      repository: { id: string };
    };
    assert.equal(repository.id, a.repoId);
    assert.deepEqual(Object.keys(repository).sort(), ['defaultBranch', 'githubFullName', 'id', 'name']);
    assert.equal(results.length, 1);
    assert.deepEqual(Object.keys(results[0].result).sort(), ['costUsd', 'id', 'judgeScores', 'latencyMs', 'retrievalMetrics']);
    assert.deepEqual(Object.keys(results[0].example).sort(), ['difficulty', 'id', 'question']);
  });

  it('returns one question with its answer, trace and repository', async () => {
    const res = await get(`/evals/runs/${a.runId}/results/${a.resultId}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      run: { id: string };
      result: { answer: string; trace: { type: string }[] };
      example: { question: string };
      repository: { id: string };
    };
    assert.equal(body.result.answer, a.marker);
    assert.equal(body.result.trace[0].type, 'final_answer');
    assert.equal(body.example.question, a.marker);
    assert.equal(body.run.id, a.runId);
    assert.deepEqual(Object.keys(body.repository).sort(), ['defaultBranch', 'githubFullName', 'id', 'name']);
    assert.equal(body.repository.id, a.repoId);
  });

  it('does not return a question through another run', async () => {
    const other = await createOwner(t, 'eval-other');
    await t.db.insert(t.schema.workspaceMembers).values({ workspaceId: other.workspaceId, userId: a.id, role: 'member' });
    // The caller can read both runs, but the result belongs to only one of them.
    assert.equal((await get(`/evals/runs/${other.runId}/results/${a.resultId}`)).status, 404);
    assert.equal((await get(`/evals/runs/${a.runId}/results/nope`)).status, 404);
  });
});
