import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum ApptStatus {
  SCHEDULED = 'scheduled',
  CONFIRMED = 'confirmed',
  RESCHEDULE = 'reschedule_requested',
  CANCELLED = 'cancelled',
  ATTENDED = 'attended',
  NO_SHOW = 'no_show',
}
export const ACTIVE_APPT = [ApptStatus.SCHEDULED, ApptStatus.CONFIRMED];

// One appointment in one Appointment Reminders & Waitlist service.
// Messages to the client carry only business, date, time and `service`.
@Schema({ timestamps: true, collection: 'appointments' })
export class Appointment {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true }) userserviceId: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) clientId?: Types.ObjectId;

  @Prop({ required: true, maxlength: 200 }) clientName: string;
  @Prop({ maxlength: 120, default: '' }) service: string;
  @Prop({ required: true }) startAt: Date;
  @Prop({ required: true }) endAt: Date;
  @Prop({ maxlength: 1000 }) notes?: string;              // owner only, never sent

  @Prop({ enum: Object.values(ApptStatus), default: ApptStatus.SCHEDULED }) status: string;
  @Prop() answeredAt?: Date;
  @Prop({ maxlength: 500 }) clientMessage?: string;
  @Prop() cancelledAt?: Date;
  @Prop({ enum: ['client', 'owner', 'calendar'], default: undefined }) cancelledBy?: string;

  // Where it came from; calendar rows keep the calendar's id + event id.
  @Prop({ enum: ['manual', 'import', 'calendar', 'waitlist'], default: 'manual' }) source: string;
  @Prop({ maxlength: 60 }) calendarId?: string;
  @Prop({ maxlength: 300 }) externalId?: string;
  @Prop() lastSeenAt?: Date;                                // last calendar sync that still had it

  @Prop({ type: [String], default: [] }) remindersSent: string[];
  @Prop() lastReminderAt?: Date;
  @Prop({ enum: ['email', 'whatsapp', ''], default: '' }) lastChannel?: string;
  @Prop({ maxlength: 300 }) lastSendError?: string;
  @Prop({ required: true, unique: true }) token: string;   // the client's private page
}

export type AppointmentDocument = Appointment & Document;
export const AppointmentSchema = SchemaFactory.createForClass(Appointment);
AppointmentSchema.index({ userserviceId: 1, startAt: 1 });
AppointmentSchema.index({ userserviceId: 1, status: 1, startAt: 1 });
AppointmentSchema.index({ userserviceId: 1, calendarId: 1, externalId: 1 }, { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } });
AppointmentSchema.index({ clientId: 1, startAt: -1 });
