import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// One invoice in an Invoice & Payment Reminders Assistant (a `userservices`
// row, pipelineType 'payment_reminders'). Field list agreed with the owner
// 2026-12-13. "collect" = a customer owes the business; "pay" = the business
// owes a supplier. Dates are "YYYY-MM-DD" strings (never shifted by time
// zones); amounts are in the invoice's own currency, 2 decimals.

export enum ReceivableStatus {
  NEEDS_REVIEW = 'needs_review', // read from a file; waits for the owner to confirm
  OPEN = 'open',                 // confirmed and unpaid: reminders run
  PAID = 'paid',
  WRITTEN_OFF = 'written_off',   // closed without (full) payment
}

// What the customer said on their payment page (collect invoices, Pro).
export enum CustomerAnswer {
  NONE = 'none',
  CLAIMED_PAID = 'claimed_paid', // "I've paid" — the owner confirms or rejects
  PROMISED = 'promised',         // "I'll pay on …" — reminders wait until then
  DISPUTED = 'disputed',         // "There's a problem" — reminders pause
}

@Schema({ timestamps: true, collection: 'receivables' })
export class Receivable {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true }) userserviceId: Types.ObjectId;

  @Prop({ enum: ['collect', 'pay'], default: 'collect' }) direction: string;
  // The customer (collect) or supplier (pay) as written on the invoice.
  @Prop({ maxlength: 200, default: '' }) partyName: string;
  // Collect: the customer record in this service's contact list.
  @Prop({ type: Types.ObjectId }) customerId?: Types.ObjectId;

  @Prop({ maxlength: 80, default: '' }) invoiceNumber: string;
  @Prop({ maxlength: 3, default: 'USD' }) currency: string;
  @Prop({ default: 0 }) amount: number;
  @Prop({ default: 0 }) amountPaid: number;
  @Prop() issueDate?: string;  // YYYY-MM-DD
  @Prop() dueDate?: string;    // YYYY-MM-DD
  @Prop({ maxlength: 2000 }) notes?: string;

  @Prop({ enum: ReceivableStatus, default: ReceivableStatus.NEEDS_REVIEW }) status: ReceivableStatus;
  @Prop() paidAt?: string;     // YYYY-MM-DD the owner recorded
  @Prop({ maxlength: 300 }) paidNote?: string;
  @Prop() closedAt?: Date;     // paid / written off (customer page link lifetime)

  // The stored file (private R2 bucket), if any.
  @Prop() fileKey?: string;
  @Prop({ maxlength: 160 }) fileName?: string;
  @Prop({ default: 0 }) fileSize: number;
  @Prop() contentType?: string;

  // Owner reminders: Pro may set this invoice's own days before the due date.
  @Prop({ type: [Number], default: undefined }) reminderOffsets?: number[];
  @Prop({ type: [String], default: [] }) remindersSent: string[];
  @Prop() lastOverdueReminderAt?: Date;

  // Customer reminders (collect, Pro): this invoice's own schedule (days
  // relative to the due date, negative = before), stages already sent,
  // paused by the owner, finished after the last stage.
  @Prop({ type: [Number], default: undefined }) customerSchedule?: number[];
  @Prop({ type: [String], default: [] }) customerStagesSent: string[];
  @Prop({ default: false }) customerPaused: boolean;
  @Prop({ default: false }) customerFinished: boolean;
  @Prop({ type: [Object], default: [] }) customerLog: { at: Date; to: string; stage: string; emailId?: string }[];
  @Prop({ enum: CustomerAnswer, default: CustomerAnswer.NONE }) customerAnswer: CustomerAnswer;
  @Prop() promisedDate?: string;
  @Prop({ maxlength: 1000 }) customerMessage?: string;
  @Prop() customerAnsweredAt?: Date;

  // What AI read from the file (audit; the fields above are what counts).
  @Prop({ enum: ['none', 'pending', 'done', 'failed', 'no_key'], default: 'none' }) extractionStatus: string;
  @Prop() extractionRunId?: string;
  @Prop({ maxlength: 300 }) extractionError?: string;
  @Prop({ type: Object }) extracted?: Record<string, any>;

  // Same invoice number + party already in this service.
  @Prop({ type: Types.ObjectId }) duplicateOfId?: Types.ObjectId;
  @Prop({ enum: ['upload', 'spreadsheet', 'manual', 'drive'], default: 'upload' }) source: string;
}

export type ReceivableDocument = Receivable & Document;
export const ReceivableSchema = SchemaFactory.createForClass(Receivable);
ReceivableSchema.index({ userserviceId: 1, status: 1, dueDate: 1 });
ReceivableSchema.index({ userserviceId: 1, createdAt: -1 });
ReceivableSchema.index({ customerId: 1, status: 1 });
ReceivableSchema.index({ extractionRunId: 1 }, { sparse: true });
ReceivableSchema.index({ fileKey: 1 }, { sparse: true });
