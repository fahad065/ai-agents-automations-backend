import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { Billing, BillingSchema } from './schemas/billing.schema';
import { InvoiceCounter, InvoiceCounterSchema } from './schemas/invoice-counter.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { EmailModule } from '../email/email.module';
import { ServicesModule } from '../services/services.module';
import { SubscriptionBillingService } from './subscription-billing.service';
import { SubscriptionRenewalCron } from './subscription-renewal.cron';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Billing.name, schema: BillingSchema },
      { name: InvoiceCounter.name, schema: InvoiceCounterSchema },
      { name: User.name, schema: UserSchema },
    ]),
    EmailModule,
    ServicesModule,
  ],
  controllers: [BillingController],
  providers: [BillingService, SubscriptionBillingService, SubscriptionRenewalCron],
  exports: [BillingService, SubscriptionBillingService],
})
export class BillingModule {}