import { readSseFrames, watchRunEvents } from './run-stream';
import { runAgentAttempt } from './run-attempt';

describe('agent SDK', () => {
  it('decodes UTF-8 and CRLF across arbitrary byte boundaries', async () => {
    const bytes = new TextEncoder().encode('event: answer\r\ndata: 资料\r\ndata: 原文\r\n\r\n');
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    });
    const frames = [];
    for await (const frame of readSseFrames(stream)) frames.push(frame);
    expect(frames).toEqual([{ name: 'answer', id: '', data: '资料\n原文' }]);
  });

  it('reconnects from the last complete sequence and rejects event gaps', async () => {
    const sse = (s: string) =>
      new Response(s, { headers: { 'content-type': 'text/event-stream' } });
    const connect = jest
      .fn()
      .mockResolvedValueOnce(sse('id: 1\nevent: run.event\ndata: A\n\n'))
      .mockResolvedValueOnce(sse('id: 1\nevent: run.event\ndata: A\n\nevent: end\ndata: OK\n\n'));
    const onEvent = jest.fn();
    expect(await watchRunEvents({ connect, onEvent })).toBe('OK');
    expect(connect.mock.calls.map(([id]) => id)).toEqual([0, 1]);
    expect(onEvent).toHaveBeenCalledTimes(1);
    await expect(
      watchRunEvents({ connect: async () => sse('id: 2\nevent: run.event\ndata: B\n\n'), onEvent }),
    ).rejects.toThrow('Gap');
  });

  it('reuses saved checkpoints on redelivery', async () => {
    const saved = new Map<string, unknown>();
    const store = {
      begin: async () => 'token',
      get: async () => ({ status: 'running' }),
      step: async (_id: string, key: string) => saved.get(key),
      checkpoint: async (_id: string, _token: string, key: string, result: unknown) => {
        saved.set(key, result);
      },
      retry: jest.fn(),
      fail: jest.fn(),
    };
    const options = {
      stop: new AbortController().signal,
      timeoutMs: 1000,
      lastAttempt: false,
      retryable: () => true,
      failureCode: () => 'failure',
    };
    const compute = jest.fn(async () => 1);
    await expect(
      runAgentAttempt(store, 'job', options, async (attempt) => {
        await attempt.checkpoint('part', compute);
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    await runAgentAttempt(store, 'job', options, async (attempt) => {
      await attempt.checkpoint('part', compute);
    });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(store.retry).toHaveBeenCalledTimes(1);
  });
});
