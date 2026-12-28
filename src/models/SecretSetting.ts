import mongoose, { Schema, Document } from 'mongoose';

// A secret the owner enters on the admin site. Only the encrypted text is stored, it is left out of every query
// unless asked for by name, and no route ever returns it.
export interface ISecretSetting extends Document {
  name: string;
  value: string;
  updatedBy?: string;
}

const SecretSettingSchema = new Schema<ISecretSetting>({
  name: { type: String, required: true, unique: true },
  value: { type: String, required: true, select: false },
  updatedBy: { type: String },
}, { timestamps: true });

export default mongoose.models.SecretSetting || mongoose.model<ISecretSetting>('SecretSetting', SecretSettingSchema);
