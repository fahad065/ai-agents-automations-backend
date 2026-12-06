import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// One document tracked by a Document Expiry & Renewal Tracker subscription
// (a `userservices` row, pipelineType 'document_tracker'). Field list agreed
// with the owner 2026-12-05. Dates are calendar dates kept as "YYYY-MM-DD"
// strings, so time zones can never shift a deadline by a day.

export enum TrackedItemStatus {
  NEEDS_REVIEW = 'needs_review', // added from a file; waits for the owner to confirm the details
  ACTIVE = 'active',             // confirmed: reminders run
  RENEWED = 'renewed',           // replaced by a newer version (kept as history)
  ARCHIVED = 'archived',         // no longer tracked
}

export const TRACKED_CATEGORIES = [
  'licence', 'insurance', 'certification', 'contract', 'lease', 'permit', 'id',
  'vehicle', 'equipment', 'warranty', 'other',
] as const;

@Schema({ timestamps: true, collection: 'trackeditems' })
export class TrackedItem {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  userId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true })
  userserviceId: Types.ObjectId;

  @Prop({ required: true, maxlength: 200 }) title: string;
  @Prop({ enum: TRACKED_CATEGORIES, default: 'other' }) category: string;

  // Who or what the document belongs to; holderEmail (Pro) also gets its reminders.
  @Prop({ maxlength: 200 }) holderName?: string;
  @Prop({ maxlength: 254 }) holderEmail?: string;
  @Prop({ maxlength: 120 }) documentNumber?: string;
  @Prop({ maxlength: 200 }) issuer?: string;

  @Prop() issueDate?: string;     // YYYY-MM-DD
  @Prop() expiryDate?: string;    // YYYY-MM-DD
  @Prop() renewalDate?: string;   // YYYY-MM-DD (contracts/leases)
  @Prop({ min: 0, max: 3650 }) noticeDays?: number;
  @Prop({ default: false }) autoRenews: boolean;

  // The stored file (private R2 bucket), if any.
  @Prop() fileKey?: string;
  @Prop({ maxlength: 160 }) fileName?: string;
  @Prop({ default: 0 }) fileSize: number;
  @Prop() contentType?: string;

  @Prop({ enum: TrackedItemStatus, default: TrackedItemStatus.NEEDS_REVIEW })
  status: TrackedItemStatus;

  // Pro: this document's own reminder schedule (days before), else the tracker's.
  @Prop({ type: [Number], default: undefined }) reminderOffsets?: number[];

  // Reminder log: stage keys already sent ("exp:2027-03-01:30"), so a stage
  // is sent once, and the last weekly overdue reminder.
  @Prop({ type: [String], default: [] }) remindersSent: string[];
  @Prop() lastOverdueReminderAt?: Date;
  @Prop({ type: [Object], default: [] }) reminderLog: { at: Date; to: string; stage: string }[];

  // What AI read from the file (kept for audit; the fields above are what counts).
  @Prop({ enum: ['none', 'pending', 'done', 'failed', 'no_key'], default: 'none' }) extractionStatus: string;
  @Prop() extractionRunId?: string;
  @Prop({ maxlength: 300 }) extractionError?: string;
  @Prop({ type: Object }) extracted?: Record<string, any>;

  @Prop({ maxlength: 2000 }) notes?: string;

  // Renewals: the version this one replaced.
  @Prop({ type: Types.ObjectId }) previousVersionId?: Types.ObjectId;
  // Same number + holder already tracked in this tracker.
  @Prop({ type: Types.ObjectId }) duplicateOfId?: Types.ObjectId;

  @Prop({ enum: ['upload', 'spreadsheet', 'manual', 'email', 'drive', 'renewal'], default: 'upload' })
  source: string;
}

export type TrackedItemDocument = TrackedItem & Document;
export const TrackedItemSchema = SchemaFactory.createForClass(TrackedItem);
TrackedItemSchema.index({ userserviceId: 1, status: 1, expiryDate: 1 });
TrackedItemSchema.index({ userserviceId: 1, createdAt: -1 });
TrackedItemSchema.index({ extractionRunId: 1 }, { sparse: true });
TrackedItemSchema.index({ fileKey: 1 }, { sparse: true });
