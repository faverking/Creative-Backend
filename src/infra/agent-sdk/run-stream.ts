interface RunStreamOptions {
  after?: number;
  signal?: AbortSignal;
  connect: (cursor: number, signal?: AbortSignal) => Promise<Response>;
  onEvent: (data: string, sequence: number) => void;
  onReconnect?: () => void;
}

// A chunk may end inside a UTF-8 character, a CRLF or an unfinished frame.
export async function* readSseFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        let name = 'message';
        let id = '';
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          const field = /^(event|id|data): ?(.*)$/.exec(line);
          if (field?.[1] === 'event') name = field[2] ?? '';
          if (field?.[1] === 'id') id = field[2] ?? '';
          if (field?.[1] === 'data') data.push(field[2] ?? '');
        }
        if (data.length) yield { name, id, data: data.join('\n') };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function waitForReconnect(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

export class RunStreamHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super('HTTP ' + status);
    this.status = status;
  }
}

async function* readRunConnection(options: RunStreamOptions, cursor: number) {
  try {
    const response = await options.connect(cursor, options.signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new RunStreamHttpError(response.status);
    }
    if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      throw new Error('Expected an event stream');
    }
    yield* readSseFrames(response.body);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof TypeError) return;
    if (error instanceof RunStreamHttpError && (error.status === 429 || error.status >= 500))
      return;
    throw error;
  }
}

/** Replay complete events once, reconnecting from the last delivered sequence. */
export async function watchRunEvents(options: RunStreamOptions): Promise<string> {
  let cursor = options.after ?? 0;
  let retryMs = 250;
  for (;;) {
    options.signal?.throwIfAborted();
    for await (const event of readRunConnection(options, cursor)) {
      if (event.name === 'end') return event.data;
      if (event.name !== 'run.event') continue;
      const sequence = Number(event.id);
      if (!/^\d+$/.test(event.id) || !Number.isSafeInteger(sequence))
        throw new Error('Invalid event sequence');
      if (sequence <= cursor) continue;
      if (sequence !== cursor + 1) throw new Error('Gap in task event sequence');
      options.onEvent(event.data, sequence);
      cursor = sequence;
      retryMs = 250;
    }
    options.onReconnect?.();
    await waitForReconnect(retryMs, options.signal);
    retryMs = Math.min(5000, retryMs * 2);
  }
}
