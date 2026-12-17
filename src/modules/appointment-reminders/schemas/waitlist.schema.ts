import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// Someone waiting for a slot (Pro). Times are in the business time zone.
@Schema({ timestamps: true, collection: 'waitlistentries' })
export class WaitlistEntry {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true }) userserviceId: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) clientId?: Types.ObjectId;
  @Prop({ required: true, maxlength: 200 }) name: string;
  @Prop({ maxlength: 254, default: '' }) email: string;
  @Prop({ maxlength: 20, default: '' }) phone: string;
  @Prop({ enum: ['en', 'ar'], default: 'en' }) language: string;
  @Prop({ maxlength: 120, default: '' }) service: string;      // '' = any service
  @Prop({ maxlength: 60, default: '' }) calendarId: string;   // '' = any staff/room
  @Prop({ type: [Number], default: [] }) days: number[];       // 0=Sun..6=Sat, [] = any day
  @Prop() fromMinute?: number;                                 // e.g. 960 = 16:00
  @Prop() toMinute?: number;
  @Prop({ maxlength: 10 }) dateFrom?: string;
  @Prop({ maxlength: 10 }) dateTo?: string;
  @Prop({ enum: ['waiting', 'booked', 'removed'], default: 'waiting' }) status: string;
  @Prop({ maxlength: 10 }) offerDay?: string;                  // local date of the last offer
  @Prop({ default: 0 }) offersThatDay: number;
  @Prop({ required: true, unique: true }) token: string;      // leave link
}

export type WaitlistEntryDocument = WaitlistEntry & Document;
export const WaitlistEntrySchema = SchemaFactory.createForClass(WaitlistEntry);
WaitlistEntrySchema.index({ userserviceId: 1, status: 1, createdAt: 1 });

// A freed slot being offered to waitlist people, a few at a time.
@Schema({ timestamps: true, collection: 'slotoffers' })
export class SlotOffer {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true }) userserviceId: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) fromAppointmentId?: Types.ObjectId;
  @Prop({ required: true }) startAt: Date;
  @Prop({ required: true }) endAt: Date;
  @Prop({ maxlength: 120, default: '' }) service: string;
  @Prop({ maxlength: 60, default: '' }) calendarId: string;
  @Prop({ enum: ['open', 'taken', 'expired'], default: 'open' }) status: string;
  @Prop({ required: true }) expiresAt: Date;
  @Prop({ type: [{ entryId: Types.ObjectId, token: String, sentAt: Date, channel: String }], default: [] })
  candidates: { entryId: Types.ObjectId; token: string; sentAt: Date; channel: string }[];
  @Prop({ type: Types.ObjectId }) takenBy?: Types.ObjectId;
  @Prop({ type: Types.ObjectId }) bookedAppointmentId?: Types.ObjectId;
}

export type SlotOfferDocument = SlotOffer & Document;
export const SlotOfferSchema = SchemaFactory.createForClass(SlotOffer);
SlotOfferSchema.index({ status: 1, expiresAt: 1 });
SlotOfferSchema.index({ 'candidates.token': 1 });
SlotOfferSchema.index({ userserviceId: 1, createdAt: -1 });
