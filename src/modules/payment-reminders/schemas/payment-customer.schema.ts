import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// A customer of the business (who owes it money) in one Invoice & Payment
// Reminders service. Entered once and reused for every invoice from them.
// Their email is only used on Pro (automatic reminders); phone/email are
// also used by the one-click "send from my own email / WhatsApp" drafts.
@Schema({ timestamps: true, collection: 'paymentcustomers' })
export class PaymentCustomer {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true }) userserviceId: Types.ObjectId;

  @Prop({ required: true, maxlength: 200 }) name: string;
  @Prop({ required: true, maxlength: 200 }) nameKey: string; // lower-case, spaces collapsed (matching)
  @Prop({ maxlength: 254, default: '' }) email: string;
  @Prop({ maxlength: 254, default: '' }) ccEmail: string;
  @Prop({ maxlength: 40, default: '' }) phone: string;
  @Prop({ enum: ['en', 'ar'], default: 'en' }) language: string;
  @Prop({ maxlength: 1000 }) notes?: string;
  // Pro: false = no automatic reminder emails to this customer (the owner's
  // choice; "Send now" still works). One schedule for everyone lives in settings.
  @Prop({ default: true }) autoReminders: boolean;

  // Unsubscribed from reminder emails (honoured always) / address bounced.
  @Prop({ default: false }) optedOut: boolean;
  @Prop() optedOutAt?: Date;
  @Prop({ default: false }) bounced: boolean;
  @Prop({ maxlength: 300 }) bounceReason?: string;

  // Private link to their payment page (long random token).
  @Prop({ index: true, sparse: true }) payToken?: string;
  // Resend ids of recent emails (bounce/complaint webhooks find the customer).
  @Prop({ type: [String], default: [] }) recentEmailIds: string[];
  @Prop() lastEmailAt?: Date;
}

export type PaymentCustomerDocument = PaymentCustomer & Document;
export const PaymentCustomerSchema = SchemaFactory.createForClass(PaymentCustomer);
PaymentCustomerSchema.index({ userserviceId: 1, nameKey: 1 }, { unique: true });
PaymentCustomerSchema.index({ recentEmailIds: 1 });
