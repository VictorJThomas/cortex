// When to sync, and how long a request waits for it (02-target-architecture.md section 5.2).

/** 'busy': another process holds the source's sync lock. */
export type Outcome = 'done' | 'busy';

/** `key` changes when the config of the project does: it is then synced at once. */
export type Target = { name: string; key: string };

export type SyncerOptions = {
  run: (name: string) => Promise<Outcome>;
  onError: (name: string, err: unknown) => void;
  intervalMs?: number;
  waitMs?: number;
  now?: () => number;
};

type State = { key: string; checkedAt?: number; busy: boolean; again?: boolean; running?: Promise<void> };

export function createSyncer({ run, onError, intervalMs = 60_000, waitMs = 2_000, now = Date.now }: SyncerOptions) {
  const states = new Map<string, State>();
  // One sync at a time: they read files and hold memory.
  let queue = Promise.resolve();

  const start = (name: string, state: State) => {
    state.running = queue = queue.then(async () => {
      try {
        const outcome = await run(name);
        state.busy = outcome === 'busy';
        // A busy source was not checked, so the next request tries again.
        state.checkedAt = state.busy ? undefined : now();
      } catch (err) {
        state.busy = false;
        state.checkedAt = now();
        onError(name, err);
      } finally {
        state.running = undefined;
        // The config changed while this ran, so it may have indexed what was asked for before.
        if (state.again) {
          state.again = false;
          start(name, state);
        }
      }
    });
  };

  /** Starts what is due, then waits a short while for the projects that are asked about. */
  return async function check(targets: readonly Target[], wanted: readonly string[]) {
    for (const { name, key } of targets) {
      let state = states.get(name);
      if (!state) states.set(name, (state = { key, busy: false }));
      if (state.running) {
        if (state.key !== key) Object.assign(state, { key, again: true });
        continue;
      }
      if (state.key === key && state.checkedAt !== undefined && now() - state.checkedAt <= intervalMs) continue;
      state.key = key;
      start(name, state);
    }

    const pending = wanted.flatMap((name) => states.get(name)?.running ?? []);
    if (pending.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(pending),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); }),
      ]);
      clearTimeout(timer);
    }
    return {
      running: wanted.filter((name) => states.get(name)?.running),
      busy: wanted.filter((name) => states.get(name)?.busy && !states.get(name)?.running),
    };
  };
}
