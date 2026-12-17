import { DocumentTrackerModule } from '../document-tracker/document-tracker.module';
import { PaymentRemindersModule } from '../payment-reminders/payment-reminders.module';
import { AppointmentRemindersModule } from '../appointment-reminders/appointment-reminders.module';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AccountDeletionController } from './account-deletion.controller';
import { AccountDeletionService } from './account-deletion.service';
import { AccountDeletionCron } from './account-deletion.cron';
import { User, UserSchema } from '../users/schemas/user.schema';
import { KnowledgeBase, KnowledgeBaseSchema } from '../chatbots/schemas/knowledge-base.schema';
import { Conversation, ConversationSchema } from '../chatbots/schemas/conversation.schema';
import { ApiKey, ApiKeySchema } from '../api-keys/schemas/api-key.schema';
import { Notification, NotificationSchema } from '../notifications/schemas/notification.schema';
import { Billing, BillingSchema } from '../billing/schemas/billing.schema';
import { ActivityLog, ActivityLogSchema } from '../activity-logs/schemas/activity-log.schema';
import { DocumentsModule } from '../documents/documents.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: KnowledgeBase.name, schema: KnowledgeBaseSchema },
      { name: Conversation.name, schema: ConversationSchema },
      { name: ApiKey.name, schema: ApiKeySchema },
      { name: Notification.name, schema: NotificationSchema },
      { name: Billing.name, schema: BillingSchema },
      { name: ActivityLog.name, schema: ActivityLogSchema },
    ]),
    DocumentsModule,
    DocumentTrackerModule,
    PaymentRemindersModule,
    AppointmentRemindersModule,
  ],
  controllers: [AccountDeletionController],
  providers: [AccountDeletionService, AccountDeletionCron],
})
export class AccountDeletionModule {}
