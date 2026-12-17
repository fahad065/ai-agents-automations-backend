import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Appointment, AppointmentSchema } from './schemas/appointment.schema';
import { ApptClient, ApptClientSchema } from './schemas/appt-client.schema';
import { SlotOffer, SlotOfferSchema, WaitlistEntry, WaitlistEntrySchema } from './schemas/waitlist.schema';
import { AppointmentRemindersService } from './appointment-reminders.service';
import { AppointmentRemindersCron } from './appointment-reminders.cron';
import { CalendarSyncService } from './calendar-sync.service';
import { AppointmentPublicController, AppointmentRemindersController } from './appointment-reminders.controller';
import { EmailModule } from '../email/email.module';
import { User, UserSchema } from '../users/schemas/user.schema';

// Appointment Reminders & Waitlist Automation (pipelineType 'appointment_reminders').
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Appointment.name, schema: AppointmentSchema },
      { name: ApptClient.name, schema: ApptClientSchema },
      { name: WaitlistEntry.name, schema: WaitlistEntrySchema },
      { name: SlotOffer.name, schema: SlotOfferSchema },
      { name: User.name, schema: UserSchema },
    ]),
    EmailModule,
  ],
  controllers: [AppointmentRemindersController, AppointmentPublicController],
  providers: [AppointmentRemindersService, AppointmentRemindersCron, CalendarSyncService],
  exports: [AppointmentRemindersService, AppointmentRemindersCron, CalendarSyncService, MongooseModule],
})
export class AppointmentRemindersModule {}
