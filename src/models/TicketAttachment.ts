import mongoose, { Document, Schema, Types } from 'mongoose';

// A file a customer attached to a support ticket. Kept in its own collection (never inside the User document)
// so file bytes cannot bloat the account record. Only PDF / PNG / JPG, validated by file signature.
export interface ITicketAttachment extends Document {
  userId: Types.ObjectId;
  ticketId: Types.ObjectId;
  originalName: string;
  displayName: string;
  mimeType: 'application/pdf' | 'image/png' | 'image/jpeg';
  size: number;
  data: Buffer;
  createdAt: Date;
}

const TicketAttachmentSchema = new Schema<ITicketAttachment>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    ticketId: { type: Schema.Types.ObjectId, required: true, index: true },
    originalName: { type: String, required: true, maxlength: 200 },
    displayName: { type: String, required: true, maxlength: 80 },
    mimeType: { type: String, required: true, enum: ['application/pdf', 'image/png', 'image/jpeg'] },
    size: { type: Number, required: true, max: 2 * 1024 * 1024 },
    data: { type: Buffer, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

export default mongoose.model<ITicketAttachment>('TicketAttachment', TicketAttachmentSchema);
