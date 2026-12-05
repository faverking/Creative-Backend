import { ConfigService } from '@nestjs/config';
import { TargetType } from '../../common/enums/target-type.enum';
import { AskModelService } from './ask-model.service';
import type { Candidate } from './ask.types';

describe('ask provider decisions', () => {
  const candidate: Candidate = {
    targetType: TargetType.TOPIC,
    targetId: 'id',
    title: '公告',
    passages: [{ field: 'content', position: 2, text: '已修复回放重影。' }],
  };
  const service = new AskModelService(
    new ConfigService({
      OPENAI_API_KEY: 'fake',
      OPENAI_QA_MODEL: 'model-a',
      DEEPSEEK_API_KEY: 'fake',
      DEEPSEEK_QA_MODEL: 'model-b',
    }),
  );
  const usage = () => ({ openai: 0, deepseek: 0, inputTokens: 0, outputTokens: 0 });
  const answer = (decision: unknown) =>
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(decision) } }],
    });
  const verify = async (c: Candidate[]) => c;
  afterEach(() => jest.restoreAllMocks());

  it('rechecks the evidence for the backup and uses at most one call per provider', async () => {
    const current = jest.fn().mockResolvedValueOnce([candidate]).mockResolvedValueOnce([]);
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(answer({ action: 'none' }));
    const counts = usage();
    await expect(
      service.decide('修复了什么？', [candidate], new AbortController().signal, counts, current),
    ).resolves.toEqual({ action: 'none' });
    expect(counts).toMatchObject({ openai: 1, deepseek: 1 });
    expect(String(fetcher.mock.calls[1][1]?.body)).not.toContain('回放重影');
  });

  it.each([
    { action: 'cite', citations: [{ candidate: 9, passage: 1, quote: '修复' }] },
    { action: 'cite', citations: [{ candidate: 1, passage: 1, quote: '虚构事实' }] },
    { action: 'rewrite', groups: [['虚构用途', '回放']] },
  ])('rejects ungrounded structured output', async (decision) => {
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(answer(decision));
    await expect(
      service.decide('修复了什么？', [candidate], new AbortController().signal, usage(), verify),
    ).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops the primary request on disconnect', async () => {
    const controller = new AbortController();
    const fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      controller.abort();
      init?.signal?.throwIfAborted();
      throw new Error('unreachable');
    });
    await expect(
      service.decide('修复', [candidate], controller.signal, usage(), verify),
    ).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
