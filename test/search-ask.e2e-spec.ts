import 'reflect-metadata';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { type Connection, Types } from 'mongoose';
import { basename, dirname, join, resolve } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { ArticlesModule } from '../src/articles/articles.module';
import { ArticlesService } from '../src/articles/articles.service';
import { TargetType } from '../src/common/enums/target-type.enum';
import { attachTraceId } from '../src/common/middleware/request-context.middleware';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { MongoModule } from '../src/infra/database/mongo.module';
import { AuditModule } from '../src/infra/audit/audit.module';
import { RedisModule } from '../src/infra/redis/redis.module';
import { StorageModule } from '../src/infra/storage/storage.module';
import { MetricsModule } from '../src/infra/metrics/metrics.module';
import { readSseFrames } from '../src/infra/agent-sdk/run-stream';
import { SearchModule } from '../src/search/search.module';
import { AskIndexWorker } from '../src/search/ask/ask-index.worker';
import { AskIndexQueue } from '../src/search/ask/ask-index-queue';
import { PublicSourceRepository } from '../src/search/ask/public-source.repository';
import { AskReaderRepository } from '../src/search/ask/ask-reader.repository';
import {
  ASK_JOB,
  ASK_PASSAGE,
  type IndexedPassage,
  type IndexJob,
} from '../src/search/ask/ask-index.schema';
import type { AskDto } from '../src/search/ask/ask.dto';
import type { AskResult } from '../src/search/ask/ask.service';
import { targetKey } from '../src/search/ask/ask.types';
import { indexTerms } from '../src/search/ask/passage';
import { startAskProxy } from './ask-proxy';

jest.setTimeout(120_000);
const httpFetch = fetch;
const owner = new Types.ObjectId();
const common = { review_status: 'approved', visibility: 'public', user_id: owner, view_count: 5 };
const articleTitle = '航线手记';
const meaningful = '补丁修复了回放时的双声道重影。';
const articleTarget = { targetType: TargetType.ARTICLE, targetId: '' };

describe('public ask over HTTP and a Mongo replica set', () => {
  let database: MongoMemoryReplSet;
  let app: INestApplication;
  let connection: Connection;
  let index: AskIndexWorker;
  let queue: AskIndexQueue;
  let base: string;
  let scratch: string;
  let proxy: Awaited<ReturnType<typeof startAskProxy>> | undefined;

  const post = (input: AskDto, signal?: AbortSignal) =>
    httpFetch(base + '/api/v1/search/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(input),
      signal,
    });
  async function ask(input: AskDto) {
    const response = await post(input);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const frames = [];
    for await (const frame of readSseFrames(response.body!)) frames.push(frame);
    expect(frames[0].name).toBe('progress');
    expect(frames.at(-1)?.name).toBe('result');
    const result = JSON.parse(frames.at(-1)!.data) as AskResult;
    expect(
      frames
        .filter((f) => f.name === 'answer')
        .map((f) => JSON.parse(f.data).text)
        .join('\n'),
    ).toBe(result.answer);
    return result;
  }
  const drain = async () => {
    while (await index.workOne(new AbortController().signal)) {
      /* drain due revisions */
    }
  };

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'mononest-ask-e2e-'));
    database = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          load: [
            () => ({
              mongo: { uri: database.getUri(), dbName: 'ask_e2e', requireTransactions: true },
              media: { storageRoot: scratch },
              redis: { enabled: false },
              ASK_ENABLED: true,
            }),
          ],
        }),
        MongoModule,
        AuditModule,
        RedisModule,
        StorageModule,
        MetricsModule,
        SearchModule,
        ArticlesModule,
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.use(attachTraceId);
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    app.useGlobalInterceptors(new ResponseInterceptor());
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    if (process.env.ASK_TEST_NGINX) {
      proxy = await startAskProxy(process.env.ASK_TEST_NGINX, scratch, base);
      base = proxy.base;
    }
    connection = app.get(getConnectionToken());
    await connection.syncIndexes();
    index = app.get(AskIndexWorker);
    queue = app.get(AskIndexQueue);
    const created = await app.get(ArticlesService).create(owner.toHexString(), {
      title: articleTitle,
      themeId: 1,
      desc: '关于航线的公开记录',
      content: '<p>' + '天气晴朗。'.repeat(200) + '</p><p>' + meaningful + '</p>',
    });
    articleTarget.targetId = String(created.id);
    expect(
      await connection
        .model<IndexJob>(ASK_JOB)
        .exists({ _id: targetKey(articleTarget), status: 'pending' }),
    ).toBeTruthy();
    const cover = new Types.ObjectId().toHexString();
    for (const author of ['林川', '江河']) {
      await connection.model('BookDetail').collection.insertOne({
        ...common,
        name: '海岸图鉴',
        desc: '记录潮汐',
        author: [author],
        cover,
      });
    }
    await connection.model('Topic').collection.insertOne({
      ...common,
      title: '潮汐模拟器',
      desc: '探索海湾',
      content: '<p>支持双人探索。</p>',
      images: [],
    });
    await connection.model('ImagePackage').collection.insertOne({
      ...common,
      title: '海湾图集',
      desc: '入港航道示意图。用于辨认夜航的进港灯标。',
      images: [],
    });
    for (let i = 0; i < 12; i++)
      await connection.model('Article').collection.insertOne({
        ...common,
        status: 'published',
        title: '航线通告 ' + i,
        desc: '例行通告',
        content: '回放资料另存。',
        images: [],
      });
    await queue.backfill();
    await drain();
    expect(await queue.backfill()).toBe(0);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await proxy?.stop();
    await app?.close();
    await database?.stop();
    if (
      scratch &&
      dirname(resolve(scratch)) === resolve(tmpdir()) &&
      basename(scratch).startsWith('mononest-ask-e2e-')
    ) {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('answers navigation for all four types without calling a provider or recording visits', async () => {
    const upstream = jest.spyOn(globalThis, 'fetch');
    for (const [question, type] of [
      [articleTitle, 'article'],
      ['海岸图鉴', 'book'],
      ['潮汐模拟器', 'topic'],
      ['海湾图集', 'image'],
    ]) {
      const result = await ask({ question });
      expect(result.cards[0].targetType).toBe(type);
      expect(result.citations[0].quote).toBe(question);
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(
      (
        await connection
          .model('Article')
          .findById(articleTarget.targetId)
          .lean<{ view_count: number }>()
          .exec()
      )?.view_count,
    ).toBe(0);
    expect(await connection.collection('history_entries').countDocuments()).toBe(0);
  });

  it('recalls the labelled target in the first eight distinct results for each public content type', async () => {
    const reader = app.get(AskReaderRepository);
    const examples = [
      [articleTitle, articleTitle],
      ['回放时的双声道重影', articleTitle],
      ['江河', '海岸图鉴'],
      ['记录潮汐', '海岸图鉴'],
      ['探索海湾', '潮汐模拟器'],
      ['支持双人探索', '潮汐模拟器'],
      ['潮汐模拟器', '潮汐模拟器'],
      ['夜航的进港灯标', '海湾图集'],
    ];
    for (const [question, expected] of examples) {
      const matches = await reader.find(indexTerms(question));
      expect(new Set(matches.map(targetKey)).size).toBe(matches.length);
      expect(matches.length).toBeLessThanOrEqual(8);
      expect(
        matches.some(
          (c) =>
            c.title === expected &&
            (question !== '江河' ||
              c.passages.some((p) => p.field === 'author' && p.text === '江河')),
        ),
      ).toBe(true);
    }
  });

  it('recalls a Chinese body-only answer and returns live paragraph evidence', async () => {
    const matches = await app.get(AskReaderRepository).find(['双声道', '重影', '回放']);
    expect(matches.length).toBeLessThanOrEqual(8);
    expect(matches.map(targetKey)).toContain(targetKey(articleTarget));
    const result = await ask({ question: '双声道重影' });
    expect(result.citations).toEqual([
      expect.objectContaining({
        targetId: articleTarget.targetId,
        quote: meaningful,
        field: 'content',
      }),
    ]);
    expect((await ask({ question: '卫星燃料定价' })).cards).toEqual([]);
  });

  it('matches a use mentioned only in the description via one grounded rewrite', async () => {
    const config = app.get(ConfigService);
    config.set('OPENAI_API_KEY', 'test-only');
    config.set('OPENAI_QA_MODEL', 'fixture');
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                action: 'rewrite',
                groups: [
                  ['夜船', '夜航'],
                  ['灯光', '灯标'],
                ],
              }),
            },
          },
        ],
      }),
    );
    try {
      const found = await ask({ question: '夜船怎么辨认灯光？', scope: 'images' });
      expect(found.cards.map((c) => c.title)).toEqual(['海湾图集']);
      expect(found.citations[0].quote).toContain('夜航的进港灯标');
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      config.set('OPENAI_API_KEY', '');
    }
    expect((await ask({ question: '入港航道收费标准', scope: 'images' })).cards).toEqual([]);
  });

  it('keeps same-title choices in order, rechecks the original ordinal and honours author qualifiers', async () => {
    const choice = await ask({ question: '《海岸图鉴》' });
    expect(choice.needsSelection).toBe(true);
    expect(choice.cards).toHaveLength(2);
    expect(choice.cards.flatMap((c) => c.authorNames).sort()).toEqual(['林川', '江河'].sort());
    const contextTargets = choice.cards.map(({ targetId, targetType }) => ({
      targetId,
      targetType,
    }));
    const specific = await ask({ question: '《海岸图鉴》林川著' });
    expect(specific.cards).toHaveLength(1);
    expect(specific.citations.map((c) => c.quote)).toContain('林川');
    const summary = await ask({ question: '《海岸图鉴》林川写的这本书讲了什么？' });
    expect(summary.cards.map((c) => c.targetId)).toEqual([specific.cards[0].targetId]);
    expect(summary.citations).toEqual([
      expect.objectContaining({ field: 'summary', quote: '记录潮汐' }),
    ]);
    const selected = await ask({ question: '第二条呢？', contextTargets });
    expect(selected.cards[0].targetId).toBe(contextTargets[1].targetId);
    await connection
      .model('BookDetail')
      .updateOne({ _id: contextTargets[1].targetId }, { visibility: 'private' })
      .exec();
    const withdrawn = await ask({ question: '第二条呢？', contextTargets });
    expect(withdrawn.answer).toBe('指定的资料当前不可用。');
    expect(withdrawn.cards).toEqual([]);
  });

  it('rolls back publication if the corresponding index task cannot be recorded', async () => {
    jest.spyOn(queue, 'enqueue').mockRejectedValueOnce(new Error('fixture index failure'));
    await expect(
      app.get(ArticlesService).create(owner.toHexString(), {
        title: '事务回归',
        desc: '合成数据',
        content: '这条事务应该回退。',
        themeId: 1,
      }),
    ).rejects.toThrow('fixture index failure');
    expect(await connection.model('Article').exists({ title: '事务回归' })).toBeNull();
  });

  it('rejects invalid scopes, context IDs and unknown request fields before opening the stream', async () => {
    for (const invalid of [
      { question: '    ' },
      { question: 'a', scope: 'private' },
      { question: 'a', contextTargets: [{ targetType: 'book', targetId: 'bad' }] },
      { question: 'a', secret: 'unused' },
    ]) {
      const response = await post(invalid as AskDto);
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/json');
      await response.body?.cancel();
    }
  });

  it('fences out a superseded index lease while an edit is being processed', async () => {
    const articles = app.get(ArticlesService);
    const row = await articles.create(owner.toHexString(), {
      title: '索引竞争',
      desc: '回归文档',
      themeId: 1,
      content: '旧版本正文。',
    });
    const target = { targetType: TargetType.ARTICLE, targetId: String(row.id) };
    const sources = app.get(PublicSourceRepository);
    const read = sources.current.bind(sources);
    let entered!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((done) => {
      entered = done;
    });
    const gate = new Promise<void>((done) => {
      release = done;
    });
    jest.spyOn(sources, 'current').mockImplementationOnce(async (t, withBody) => {
      const source = await read(t, withBody);
      entered();
      await gate;
      return source;
    });
    const oldWork = index.workOne(new AbortController().signal);
    try {
      await paused;
      await articles.update(target.targetId, owner.toHexString(), {
        content: '新版依据已经发布。',
      });
      expect(await queue.backfill()).toBe(0);
    } finally {
      release();
    }
    await oldWork;
    await drain();
    const rows = await connection
      .collection('ask_passages')
      .find({ target_key: targetKey(target), field: 'content' })
      .toArray();
    expect(rows.map((r) => r.text)).toEqual(['新版依据已经发布。']);
  });

  it('falls back once and streams a verifiable answer from the backup', async () => {
    const config = app.get(ConfigService);
    for (const name of ['OPENAI', 'DEEPSEEK']) {
      config.set(name + '_API_KEY', 'test-only');
      config.set(name + '_QA_MODEL', 'fixture');
    }
    const fetcher = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  action: 'cite',
                  citations: [{ candidate: 1, passage: 1, quote: meaningful }],
                }),
              },
            },
          ],
        }),
      );
    try {
      const result = await ask({ question: '《航线手记》修复了什么重影？' });
      expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
        'api.openai.com',
        'api.deepseek.com',
      ]);
      expect(result.citations[0].quote).toBe(meaningful);
    } finally {
      config.set('OPENAI_API_KEY', '');
      config.set('DEEPSEEK_API_KEY', '');
    }
  });

  it('propagates a streaming client disconnect to the provider without another call', async () => {
    const config = app.get(ConfigService);
    config.set('OPENAI_API_KEY', 'test-only');
    config.set('OPENAI_QA_MODEL', 'fixture');
    let entered!: () => void;
    let aborted!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    const stopped = new Promise<void>((done) => {
      aborted = done;
    });
    const fetcher = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      entered();
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener(
          'abort',
          () => {
            aborted();
            reject(new Error('abort'));
          },
          { once: true },
        );
      });
    });
    const controller = new AbortController();
    try {
      const response = await post({ question: '《航线手记》修复了什么？' }, controller.signal);
      await started;
      controller.abort();
      await response.body?.cancel().catch(() => undefined);
      await stopped;
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0][1]?.signal?.reason?.name).toBe('AbortError');
    } finally {
      controller.abort();
      config.set('OPENAI_API_KEY', '');
    }
  });

  it.each(['private', 'edited'])(
    'streams progress and drops %s evidence changed during the model call',
    async (change) => {
      const config = app.get(ConfigService);
      config.set('OPENAI_API_KEY', 'test-only');
      config.set('OPENAI_QA_MODEL', 'fixture');
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const gate = new Promise<void>((done) => {
        release = done;
      });
      const article = connection.model('Article');
      const original = await article
        .findById(articleTarget.targetId, { content: 1, visibility: 1 })
        .lean<{ content: string; visibility: string }>()
        .exec();
      let offered = '';
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        offered = String(init?.body);
        entered();
        await gate;
        return Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  action: 'cite',
                  citations: [{ candidate: 1, passage: 1, quote: meaningful }],
                }),
              },
            },
          ],
        });
      });
      try {
        const response = await post({ question: '《航线手记》修复了哪些重影？' });
        const stream = readSseFrames(response.body!);
        expect((await stream.next()).value).toMatchObject({ name: 'progress' });
        await started;
        expect(offered).toContain(meaningful);
        await article
          .updateOne(
            { _id: articleTarget.targetId },
            change === 'private' ? { visibility: 'private' } : { content: '现已撤回该说明。' },
          )
          .exec();
        release();
        const rest = [];
        for await (const frame of stream) rest.push(frame.data);
        expect(rest.join('')).not.toContain('双声道');
        expect(JSON.parse(rest.at(-1)!).cards).toEqual([]);
      } finally {
        release();
        config.set('OPENAI_API_KEY', '');
        await article
          .updateOne(
            { _id: articleTarget.targetId },
            { content: original!.content, visibility: original!.visibility },
          )
          .exec();
      }
    },
  );

  it.each([false, true])(
    'resumes a durable partial batch after interruption (source changed: %s)',
    async (changed) => {
      const article = await app.get(ArticlesService).create(owner.toHexString(), {
        title: changed ? '旧版修改任务' : '中断重试任务',
        desc: '分批索引',
        themeId: 1,
        content: Array.from({ length: 130 }, (_, i) => '原始段落' + i).join('\n'),
      });
      const key = targetKey({ targetType: TargetType.ARTICLE, targetId: String(article.id) });
      const rows = connection.model<IndexedPassage>(ASK_PASSAGE);
      const write = rows.bulkWrite.bind(rows);
      const first = jest
        .spyOn(rows, 'bulkWrite')
        .mockImplementationOnce(write)
        .mockRejectedValueOnce(new Error('fixture interruption'));
      await expect(index.workOne(new AbortController().signal)).rejects.toThrow(
        'fixture interruption',
      );
      first.mockRestore();
      const jobs = connection.model<IndexJob>(ASK_JOB);
      expect(await jobs.findById(key).lean().exec()).toMatchObject({
        status: 'pending',
        checkpoint: 1,
      });
      expect(await rows.countDocuments({ target_key: key })).toBe(64);
      if (changed) {
        await connection
          .model('Article')
          .updateOne({ _id: article.id }, { content: '旧版服务写入的新说明。' })
          .exec();
      }
      await jobs.updateOne({ _id: key }, { available_at: new Date(0) }).exec();
      const resume = jest.spyOn(rows, 'bulkWrite');
      await drain();
      expect(resume).toHaveBeenCalledTimes(changed ? 1 : 2);
      expect(await rows.countDocuments({ target_key: key })).toBe(changed ? 3 : 132);
      expect(await jobs.findById(key).lean().exec()).toMatchObject({ status: 'ready' });
      if (changed)
        expect(await rows.exists({ target_key: key, text: '旧版服务写入的新说明。' })).toBeTruthy();
    },
  );

  it('recovers an expired lease and cleans stale passages after an edit or deletion', async () => {
    const articles = app.get(ArticlesService);
    await articles.update(articleTarget.targetId, owner.toHexString(), {
      content: '新的索引条目。',
    });
    const jobs = connection.model<IndexJob>(ASK_JOB);
    await jobs
      .updateOne(
        { _id: targetKey(articleTarget) },
        {
          status: 'running',
          token: 'interrupted',
          available_at: new Date(0),
          attempts: 1,
        },
      )
      .exec();
    await drain();
    expect((await ask({ question: '新的索引条目' })).cards[0].targetId).toBe(
      articleTarget.targetId,
    );
    const old = await connection
      .collection('ask_passages')
      .countDocuments({ target_key: targetKey(articleTarget), text: meaningful });
    expect(old).toBe(0);
    await articles.deleteArticle(articleTarget.targetId, owner.toHexString(), {
      physicalDelete: false,
      cascadeMedia: false,
    });
    expect(await jobs.exists({ _id: targetKey(articleTarget) })).toBeNull();
    expect((await ask({ question: articleTitle })).cards).toEqual([]);
  });
});
