import mongoose, { Schema, Document } from 'mongoose';

// A record of what admins did (and of refused attempts), kept so a bad action can be traced to a person.
// It stores the route and the target id, never request bodies, passwords or card data.
export interface IAdminAudit extends Document {
  adminId?: string;
  adminEmail?: string;
  method: string;
  path: string;
  targetId?: string;
  status: number;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
}

const AdminAuditSchema = new Schema<IAdminAudit>({
  adminId: { type: String },
  adminEmail: { type: String },
  method: { type: String, required: true },
  path: { type: String, required: true },
  targetId: { type: String },
  status: { type: Number, required: true },
  ip: { type: String },
  userAgent: { type: String, maxlength: 300 },
}, { timestamps: { createdAt: true, updatedAt: false } });

AdminAuditSchema.index({ createdAt: -1 });

export default mongoose.models.AdminAudit || mongoose.model<IAdminAudit>('AdminAudit', AdminAuditSchema);
