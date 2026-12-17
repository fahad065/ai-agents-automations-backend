import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// A client of the business (who books appointments), one per name.
@Schema({ timestamps: true, collection: 'apptclients' })
export class ApptClient {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'UserService', required: true }) userserviceId: Types.ObjectId;
  @Prop({ required: true, maxlength: 200 }) name: string;
  @Prop({ required: true, maxlength: 200 }) nameKey: string;
  @Prop({ maxlength: 254, default: '' }) email: string;
  @Prop({ maxlength: 20, default: '' }) phone: string;
  @Prop({ enum: ['en', 'ar'], default: 'en' }) language: string;
  @Prop({ maxlength: 1000 }) notes?: string;
  @Prop({ default: true }) autoReminders: boolean;   // owner's switch
  @Prop({ default: false }) optedOut: boolean;      // client unsubscribed
  @Prop({ default: false }) bounced: boolean;
  @Prop({ default: 0 }) attended: number;
  @Prop({ default: 0 }) noShows: number;
}

export type ApptClientDocument = ApptClient & Document;
export const ApptClientSchema = SchemaFactory.createForClass(ApptClient);
ApptClientSchema.index({ userserviceId: 1, nameKey: 1 }, { unique: true });
ApptClientSchema.index({ userserviceId: 1, email: 1 });
ApptClientSchema.index({ userserviceId: 1, phone: 1 });
