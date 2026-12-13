import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Receivable, ReceivableSchema } from './schemas/receivable.schema';
import { PaymentCustomer, PaymentCustomerSchema } from './schemas/payment-customer.schema';
import { PaymentRemindersService } from './payment-reminders.service';
import { PaymentRemindersCron } from './payment-reminders.cron';
import { PaymentPublicController, PaymentRemindersController } from './payment-reminders.controller';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { PipelineRunsModule } from '../pipeline-runs/pipeline-runs.module';
import { EmailModule } from '../email/email.module';
import { User, UserSchema } from '../users/schemas/user.schema';

// Invoice & Payment Reminders Assistant (automation, pipelineType 'payment_reminders').
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Receivable.name, schema: ReceivableSchema },
      { name: PaymentCustomer.name, schema: PaymentCustomerSchema },
      { name: User.name, schema: UserSchema },
    ]),
    ApiKeysModule,
    PipelineRunsModule,
    EmailModule,
  ],
  controllers: [PaymentRemindersController, PaymentPublicController],
  providers: [PaymentRemindersService, PaymentRemindersCron],
  exports: [PaymentRemindersService, PaymentRemindersCron, MongooseModule],
})
export class PaymentRemindersModule {}
