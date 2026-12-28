'use client';
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { load, type Loaded } from '@/lib/load';

/** GET `path` through the proxy; null asks for nothing. `pick` must be stable, so declare it outside the component. */
export function useLoaded<T>(path: string | null, pick: (body: unknown) => T | undefined) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ path: string; attempt: number; result: Loaded<T> } | null>(null);

  useEffect(() => {
    if (path === null) return;
    let active = true;
    load(() => apiFetch(path), pick).then((result) => {
      if (active) setState({ path, attempt, result });
    });
    return () => { active = false; };
  }, [path, pick, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return {
    /** Null until the first answer for this path. */
    result: state?.path === path ? state.result : null,
    retrying: state !== null && state.attempt !== attempt,
    retry,
  };
}
