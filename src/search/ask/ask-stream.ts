import { Logger } from '@nestjs/common';
import { once } from 'node:events';
import type { Response } from 'express';
import type { AskDto } from './ask.dto';
import type { AskService } from './ask.service';

export async function sendAskStream(service: AskService, input: AskDto, response: Response) {
  if (response.destroyed) return;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  response.once('close', stop);
  const traceId = String(response.getHeader('x-trace-id') ?? '');
  const started = performance.now();
  let firstAnswerMs: number | undefined;
  let outcome = 'error';
  response.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();
  const heartbeat = setInterval(() => {
    if (!response.destroyed && !response.writableNeedDrain) response.write(': heartbeat\n\n');
  }, 10_000);
  async function send(event: string, data: unknown) {
    signal.throwIfAborted();
    if (!response.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')) {
      await once(response, 'drain', { signal });
    }
  }
  try {
    const { result, sentences } = await service.ask(
      input,
      signal,
      (stage) => send('progress', { stage }),
      traceId,
    );
    for (const [i, text] of sentences.entries()) {
      const id = i + (result.needsSelection ? 0 : 1);
      const citation = result.citations.find((c) => c.id === id);
      await send('answer', { text, citations: citation ? [citation] : [] });
      firstAnswerMs ??= Math.round(performance.now() - started);
    }
    await send('result', result);
    outcome = 'ok';
  } catch {
    if (!signal.aborted && !response.destroyed)
      await send('error', { message: '问答暂时不可用，请稍后重试。', traceId });
  } finally {
    Logger.log(
      {
        event: 'ask_stream',
        traceId,
        outcome: signal.aborted ? 'cancelled' : outcome,
        firstAnswerMs,
        elapsedMs: Math.round(performance.now() - started),
      },
      'SearchAsk',
    );
    clearInterval(heartbeat);
    response.off('close', stop);
    if (!response.destroyed) response.end();
  }
}
