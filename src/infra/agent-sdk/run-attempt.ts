interface AttemptStore<R extends { status: string }> {
  begin(id: string): Promise<string | null>;
  get(id: string): Promise<R | null>;
  step(id: string, name: string): Promise<unknown>;
  checkpoint(id: string, token: string, name: string, value: unknown): Promise<void>;
  retry(id: string, token: string, reason: string): Promise<void>;
  fail(id: string, token: string, reason: string): Promise<void>;
}

interface Attempt<R> {
  run: R;
  token: string;
  signal: AbortSignal;
  checkpoint<T>(name: string, compute: () => Promise<T>): Promise<T>;
}

/** Own the timeout, durable checkpoints and cancellation monitor for one leased queue delivery. */
export async function runAgentAttempt<R extends { status: string }>(
  store: AttemptStore<R>,
  id: string,
  options: {
    stop: AbortSignal;
    lastAttempt: boolean;
    timeoutMs: number;
    retryable(error: unknown): boolean;
    failureCode(error: unknown, timedOut: boolean): string;
  },
  execute: (attempt: Attempt<R>) => Promise<void>,
) {
  const token = await store.begin(id);
  if (!token) return;
  const cancellation = new AbortController();
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.stop, timeout, cancellation.signal]);
  let polling = false;
  const poll = setInterval(async () => {
    if (polling || signal.aborted) return;
    polling = true;
    try {
      if ((await store.get(id))?.status === 'cancelled') cancellation.abort();
    } catch {
      // Durable writes also check the lease.
    } finally {
      polling = false;
    }
  }, 750);
  try {
    const run = await store.get(id);
    if (!run || run.status !== 'running') return;
    signal.throwIfAborted();
    await execute({
      run,
      token,
      signal,
      async checkpoint<T>(name: string, compute: () => Promise<T>) {
        signal.throwIfAborted();
        const saved = await store.step(id, name);
        signal.throwIfAborted();
        if (saved !== undefined) return saved as T;
        const value = await compute();
        signal.throwIfAborted();
        await store.checkpoint(id, token, name, value);
        return value;
      },
    });
  } catch (error) {
    if (cancellation.signal.aborted || (await store.get(id))?.status === 'cancelled') return;
    if (!options.lastAttempt && (signal.aborted || options.retryable(error))) {
      await store.retry(id, token, timeout.aborted ? 'attempt_timeout' : 'upstream_retry');
      throw error;
    }
    await store.fail(id, token, options.failureCode(error, timeout.aborted));
  } finally {
    clearInterval(poll);
  }
}
