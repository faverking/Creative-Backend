import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Article, ArticleSchema } from '../../articles/schemas/article.schema';
import { BookDetail, BookDetailSchema } from '../../books/schemas/book.schema';
import { Topic, TopicSchema } from '../../topics/schemas/topic.schema';
import { ImagePackage, ImagePackageSchema } from '../../images/schemas/image.schema';
import { AskIndexQueue } from './ask-index-queue';
import { ASK_JOB, ASK_PASSAGE, jobSchema, passageSchema } from './ask-index.schema';
import { AskIndexWorker } from './ask-index.worker';
import { PublicSourceRepository } from './public-source.repository';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ASK_JOB, schema: jobSchema },
      { name: ASK_PASSAGE, schema: passageSchema },
      { name: Article.name, schema: ArticleSchema },
      { name: BookDetail.name, schema: BookDetailSchema },
      { name: Topic.name, schema: TopicSchema },
      { name: ImagePackage.name, schema: ImagePackageSchema },
    ]),
  ],
  providers: [AskIndexQueue, AskIndexWorker, PublicSourceRepository],
  exports: [MongooseModule, AskIndexQueue, AskIndexWorker, PublicSourceRepository],
})
export class AskIndexModule {}
