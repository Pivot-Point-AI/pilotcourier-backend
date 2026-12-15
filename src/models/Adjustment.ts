import mongoose, { Schema } from 'mongoose';
const schema = new Schema({
  shipmentId: { type: Schema.Types.ObjectId, required: true },
  invoiceReference: { type: String, required: true },
  carrierAmount: Number, amount: Number, currency: String,
  bookedWeight: String, carrierWeight: String, adminId: String,
  status: { type: String, default: 'processing' },
  providerId: String, reason: String, emailedAt: Date,
}, { timestamps: true });
schema.index({ shipmentId: 1, invoiceReference: 1 }, { unique: true });
export default mongoose.model('Adjustment', schema);
