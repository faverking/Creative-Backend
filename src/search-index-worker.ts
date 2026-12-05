import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { configurationLoaders } from './config/configuration';
import { envValidationSchema } from './config/env.validation';
import { MongoModule } from './infra/database/mongo.module';
import { AskIndexQueue } from './search/ask/ask-index-queue';
import { AskIndexModule } from './search/ask/ask-index.module';
import { AskIndexWorker } from './search/ask/ask-index.worker';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath:
        process.env.NODE_ENV === 'production' ? ['.env'] : ['.env.local', '.env.dev', '.env'],
      validationSchema: envValidationSchema,
      load: configurationLoaders,
    }),
    MongoModule,
    AskIndexModule,
  ],
})
class IndexWorkerModule {}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const app = await NestFactory.createApplicationContext(IndexWorkerModule);
  try {
    if (process.argv.includes('--backfill')) {
      const queued = await app.get(AskIndexQueue).backfill(controller.signal);
      console.log(JSON.stringify({ event: 'ask_index_backfill', queued }));
    } else {
      process.send?.('ready');
      await app.get(AskIndexWorker).run(controller.signal);
    }
  } finally {
    await app.close();
  }
}
void main().catch((error: unknown) => {
  console.error('Search index worker exited', error instanceof Error ? error.name : 'unknown');
  process.exitCode = 1;
});
