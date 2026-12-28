'use client';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { readView, viewQuery, type View } from '@/lib/evals';

/** The filters and the sort, kept in the URL so that reload, Back and a shared link show the same thing. */
export function useView() {
  const pathname = usePathname();
  const view = readView(useSearchParams());
  // Replaces the entry: Back leaves the page, not the last keystroke.
  const setView = (patch: Partial<View>) => {
    const now = readView(new URLSearchParams(window.location.search));
    window.history.replaceState(null, '', pathname + viewQuery({ ...now, ...patch }));
  };
  return { view, query: viewQuery(view), setView };
}

const RUNS_VIEW = 'evals:runs-view';
const never = () => () => {};

/** Keeps the runs table's filter and sort for the way back to it. */
export function useRememberRunsView(query: string) {
  useEffect(() => sessionStorage.setItem(RUNS_VIEW, query), [query]);
}

export function useRunsHref() {
  const stored = useSyncExternalStore(never, () => sessionStorage.getItem(RUNS_VIEW) ?? '', () => '');
  return `/dashboard/evals${viewQuery(readView(new URLSearchParams(stored)))}`;
}

/**
 * The text of a filter box. The URL holds what it means and updates a little later, so
 * the box keeps its own text until the two disagree.
 */
export function useDraft<T>(value: T, parse: (text: string) => T, format: (value: T) => string) {
  const [state, setState] = useState({ value, text: format(value) });
  if (!Object.is(state.value, value)) {
    setState({ value, text: Object.is(parse(state.text), value) ? state.text : format(value) });
  }
  return [state.text, (text: string) => setState((s) => ({ ...s, text }))] as const;
}
