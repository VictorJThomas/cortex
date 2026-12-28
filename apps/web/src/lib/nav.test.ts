import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { navCurrent } from './nav';

describe('navCurrent', () => {
  it('marks the exact page', () => {
    assert.equal(navCurrent('/dashboard', '/dashboard'), 'page');
    assert.equal(navCurrent('/dashboard/evals', '/dashboard/evals'), 'page');
  });

  it('marks the section of a child page', () => {
    assert.equal(navCurrent('/dashboard/evals', '/dashboard/evals/abc'), 'true');
    assert.equal(navCurrent('/dashboard', '/dashboard/repositories/abc/chat'), 'true');
    assert.equal(navCurrent('/dashboard', '/dashboard/conversations/abc'), 'true');
  });

  it('does not treat Repositories as the parent of the other sections', () => {
    assert.equal(navCurrent('/dashboard', '/dashboard/evals'), undefined);
    assert.equal(navCurrent('/dashboard', '/dashboard/usage'), undefined);
  });

  it('does not match on a shared prefix', () => {
    assert.equal(navCurrent('/dashboard/evals', '/dashboard/evals-archive'), undefined);
  });
});
