import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcryptjs';

export interface ISavedPackage {
  _id?: any;
  name: string;
  description: string;
  length: number;
  width: number;
  height: number;
  weight: number;
  dimensionUnit: 'cm' | 'in';
  weightUnit: 'kg' | 'lbs';
  specialHandling: boolean;
}

export interface ISavedProduct {
  _id?: any;
  productName: string;
  productCode: string;
  description: string;
  harmonizedCode: string;
  unitPrice: number;
  originCountry: string;
}

/** A customer asking us to connect an online store. Nothing is synced automatically: our team finishes the setup. */
export const STORE_PLATFORMS = [
  'Amazon Seller Central', 'BigCommerce', 'BigCommerce2.0', 'eBay', 'Etsy', 'Magento2.0',
  'ShipHero', 'Shopify', 'Squarespace', 'Wix', 'WooCommerce',
] as const;
export const MAX_STORE_REQUESTS = 20;

export interface IStoreRequest {
  _id?: any;
  platform: (typeof STORE_PLATFORMS)[number];
  storeName: string;
  storeUrl: string;
  status: 'Pending setup';
  createdAt: Date;
  updatedAt: Date;
}

export interface ITicket {
  _id?: any;
  /** Customer-facing number, a sequence per account. Older tickets have none; the API numbers them by position. */
  ticketNumber?: number;
  contactEmail?: string;
  subject: string;
  type: string;
  message: string;
  orderNumber?: string;
  status: 'open' | 'in_progress' | 'closed';
  adminNote?: string;
  handledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface IUser extends Document {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  password: string;
  role: 'customer' | 'admin';
  isActive: boolean;
  emailVerified: boolean;
  totpEnabled?: boolean;
  totpSecret?: string;
  lastTotpStep?: number;
  company?: string;
  invoicingEmail?: string;
  address?: {
    street: string;
    street2?: string;
    city: string;
    province: string;
    postalCode: string;
    country: string;
  };
  savedAddresses: Array<{
    _id?: any;
    label?: string;
    name: string;
    company?: string;
    street: string;
    street2?: string;
    city: string;
    province?: string;
    postalCode: string;
    country: string;
    phone?: string;
    email?: string;
    /** Legacy "default address" flag from before Default From / Default To existed. */
    isDefault?: boolean;
    residential?: boolean;
    isDefaultFrom?: boolean;
    isDefaultTo?: boolean;
  }>;
  savedPackages: ISavedPackage[];
  savedProducts: ISavedProduct[];
  tickets: ITicket[];
  storeRequests: IStoreRequest[];
  /** System Settings page. No defaults here on purpose: see utils/user-settings.ts. */
  settings?: {
    language?: 'en' | 'fr';
    showSteps?: boolean;
    defaultPage?: 'quote' | 'booking';
    notifyRecipient?: boolean;
    unit?: 'metric' | 'imperial';
    labelSize?: '4x6' | 'letter';
    shopifyDutiesTaxes?: boolean;
    addressValidation?: boolean;
    showRetailPrices?: boolean;
    skipPayment?: boolean;
  };
  settingsSavedAt?: Date;
  /** Stripe Customer for saved cards (only created when SAVED_CARDS_ENABLED). Never accepted from a client. */
  stripeCustomerId?: string;
  resetPasswordToken?: string;
  resetPasswordExpires?: Date;
  createdAt: Date;
  updatedAt: Date;
  comparePassword(candidatePassword: string): Promise<boolean>;
  fullName: string;
}

// netParcel contacts can have no state, phone or email (e.g. overseas contacts), so those are optional here.
const AddressSchema = new Schema({
  label: { type: String },
  name: { type: String, required: true, trim: true },
  company: { type: String, trim: true },
  street: { type: String, required: true, trim: true },
  street2: { type: String, trim: true },
  city: { type: String, required: true, trim: true },
  province: { type: String, trim: true },
  postalCode: { type: String, trim: true }, // optional, as in netParcel's contact form
  country: { type: String, required: true, default: 'CA', trim: true },
  phone: { type: String, trim: true },
  email: { type: String, trim: true, lowercase: true },
  isDefault: { type: Boolean, default: false },
  residential: { type: Boolean, default: false },
  isDefaultFrom: { type: Boolean, default: false },
  isDefaultTo: { type: Boolean, default: false },
});

const SavedPackageSchema = new Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  length: { type: Number, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  weight: { type: Number, required: true },
  dimensionUnit: { type: String, enum: ['cm', 'in'], default: 'in' },
  weightUnit: { type: String, enum: ['kg', 'lbs'], default: 'lbs' },
  specialHandling: { type: Boolean, default: false },
}, { timestamps: true });

const SavedProductSchema = new Schema({
  productName: { type: String, required: true, trim: true },
  productCode: { type: String, required: true, trim: true },
  description: { type: String, trim: true },
  harmonizedCode: { type: String, trim: true },
  unitPrice: { type: Number, default: 0 },
  originCountry: { type: String, default: 'CA', trim: true },
}, { timestamps: true });

const StoreRequestSchema = new Schema({
  platform: { type: String, enum: STORE_PLATFORMS, required: true },
  storeName: { type: String, required: true, trim: true, maxlength: 80 },
  storeUrl: { type: String, required: true, trim: true, maxlength: 200 },
  status: { type: String, enum: ['Pending setup'], default: 'Pending setup' },
}, { timestamps: true });

const TicketSchema = new Schema({
  ticketNumber: { type: Number },
  contactEmail: { type: String, maxlength: 254 },
  subject: { type: String, required: true },
  type: { type: String, default: 'general' },
  message: { type: String, required: true },
  orderNumber: { type: String },
  status: { type: String, enum: ['open', 'in_progress', 'closed'], default: 'open' },
  adminNote: { type: String, maxlength: 1000 },
  handledAt: { type: Date },
}, { timestamps: true });

const UserSchema = new Schema<IUser>(
  {
    firstName: { type: String, required: true, trim: true },
    lastName: { type: String, required: true, trim: true },
    email: {
      type: String, required: true, unique: true,
      lowercase: true, trim: true,
      // One mailbox only. The old /^\S+@\S+\.\S+$/ accepted "a@x.com,b@y.com", which nodemailer
      // treats as two recipients (mail relay / phishing from our domain).
      match: [/^[^\s@,;<>"'()[\]\\]+@[^\s@,;<>"'()[\]\\]+\.[^\s@,;<>"'()[\]\\]+$/, 'Please enter a valid email'],
    },
    phone: { type: String, required: true, trim: true },
    password: { type: String, required: true, minlength: 8, select: false },
    role: { type: String, enum: ['customer', 'admin'], default: 'customer' },
    isActive: { type: Boolean, default: true },
    emailVerified: { type: Boolean, default: false },
    // Authenticator-app sign-in for admins. The secret is stored encrypted (see utils/totp.ts) and never selected by default.
    totpEnabled: { type: Boolean, default: false },
    totpSecret: { type: String, select: false },
    lastTotpStep: { type: Number, select: false },
    company: { type: String },
    invoicingEmail: { type: String, trim: true, lowercase: true },
    address: {
      street: { type: String },
      street2: { type: String },
      city: { type: String },
      province: { type: String },
      postalCode: { type: String },
      country: { type: String, default: 'CA' },
    },
    savedAddresses: [AddressSchema],
    savedPackages: [SavedPackageSchema],
    savedProducts: [SavedProductSchema],
    tickets: [TicketSchema],
    storeRequests: [StoreRequestSchema],
    settings: {
      language: { type: String, enum: ['en', 'fr'] },
      showSteps: { type: Boolean },
      defaultPage: { type: String, enum: ['quote', 'booking'] },
      notifyRecipient: { type: Boolean },
      unit: { type: String, enum: ['metric', 'imperial'] },
      labelSize: { type: String, enum: ['4x6', 'letter'] },
      shopifyDutiesTaxes: { type: Boolean },
      addressValidation: { type: Boolean },
      showRetailPrices: { type: Boolean },
      skipPayment: { type: Boolean },
    },
    settingsSavedAt: { type: Date },
    stripeCustomerId: { type: String, select: false },
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

UserSchema.virtual('fullName').get(function () {
  return `${this.firstName} ${this.lastName}`;
});

UserSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

UserSchema.methods.comparePassword = async function (candidatePassword: string): Promise<boolean> {
  return bcrypt.compare(candidatePassword, this.password);
};

export default mongoose.model<IUser>('User', UserSchema);
