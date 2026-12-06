import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { TrackedItem, TrackedItemSchema } from './schemas/tracked-item.schema';
import { DocumentTrackerService } from './document-tracker.service';
import { DocumentTrackerController } from './document-tracker.controller';
import { DocumentTrackerReminders } from './document-tracker.reminders';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { PipelineRunsModule } from '../pipeline-runs/pipeline-runs.module';
import { EmailModule } from '../email/email.module';
import { User, UserSchema } from '../users/schemas/user.schema';

// Document Expiry & Renewal Tracker (automation, pipelineType 'document_tracker').
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: TrackedItem.name, schema: TrackedItemSchema },
      { name: User.name, schema: UserSchema },
    ]),
    ApiKeysModule,
    PipelineRunsModule,
    EmailModule,
  ],
  controllers: [DocumentTrackerController],
  providers: [DocumentTrackerService, DocumentTrackerReminders],
  exports: [DocumentTrackerService, MongooseModule],
})
export class DocumentTrackerModule {}
