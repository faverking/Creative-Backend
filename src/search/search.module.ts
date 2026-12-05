import { Module } from '@nestjs/common';
import { AskIndexModule } from './ask/ask-index.module';
import { AskReaderRepository } from './ask/ask-reader.repository';
import { AskService } from './ask/ask.service';
import { AskModelService } from './ask/ask-model.service';
import { WorkspaceModule } from '../workspace/workspace.module';
import { FeaturedContentsModule } from '../featured-contents/featured-contents.module';
import { MediaModule } from '../media/media.module';
import { UsersModule } from '../users/users.module';
import { SearchContentPresenter } from './search-content.presenter';
import { SearchController } from './search.controller';
import { SearchFeaturedService } from './search-featured.service';
import { SearchQueryService } from './search-query.service';
import { SearchRelatedService } from './search-related.service';
import { SearchRepository } from './repositories/search.repository';
import { SearchService } from './search.service';

@Module({
  imports: [
    AskIndexModule,
    WorkspaceModule,
    MediaModule,
    UsersModule,
    FeaturedContentsModule,
  ],
  controllers: [SearchController],
  providers: [
    AskReaderRepository,
    AskService,
    AskModelService,
    SearchService,
    SearchRepository,
    SearchQueryService,
    SearchFeaturedService,
    SearchRelatedService,
    SearchContentPresenter,
  ],
  exports: [SearchService, AskIndexModule],
})
export class SearchModule {}
