import mongoose, { Document, Schema } from 'mongoose';

// A message sent through the public Contact form. Kept so staff can read and follow it up in the admin panel;
// the e-mail to support is still sent exactly as before.
export interface IContactMessage extends Document {
  name: string;
  email: string;
  subject: string;
  message: string;
  emailSent: boolean;
  status: 'new' | 'handled';
  handledAt?: Date;
  handledBy?: string;
  note?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ContactMessageSchema = new Schema<IContactMessage>(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    subject: { type: String, required: true, trim: true, maxlength: 150 },
    message: { type: String, required: true, maxlength: 5000 },
    emailSent: { type: Boolean, default: true },
    status: { type: String, enum: ['new', 'handled'], default: 'new', index: true },
    handledAt: { type: Date },
    handledBy: { type: String },
    note: { type: String, maxlength: 1000 },
  },
  { timestamps: true }
);

export default mongoose.model<IContactMessage>('ContactMessage', ContactMessageSchema);
