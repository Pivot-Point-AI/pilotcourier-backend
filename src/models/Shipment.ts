import { isPostalRequired } from '../utils/postal';
import mongoose, { Document, Schema } from 'mongoose';

export type ShipmentStatus =
  | 'quote'
  | 'pending_payment'
  | 'paid'
  | 'label_pending'
  | 'label_generated'
  | 'pickup_scheduled'
  | 'in_transit'
  | 'out_for_delivery'
  | 'delivered'
  | 'cancelled'
  | 'refund_requested'
  | 'refunded';

export interface IAddress {
  name: string;
  company?: string;
  street: string;
  street2?: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
  phone: string;
  email?: string;
  isResidential?: boolean;
  addressType?: 'consumer' | 'business';
}

export interface IParcel {
  weight: number;
  weightUnit: 'kg' | 'lbs';
  length: number;
  width: number;
  height: number;
  dimensionUnit: 'cm' | 'in';
  description: string;
  declaredValue?: number;
  insuranceAmount?: number;
  specialHandling?: boolean;
  freightClass?: string;
  quantity: number;
}

export interface IPickupDetails {
  method: 'schedule_pickup' | 'drop_off';
  location?: string;
  instructions?: string;
  pickupDate?: string;
  readyHour?: string;
  readyMin?: string;
  closeHour?: string;
  closeMin?: string;
}

export interface ISpecialServices {
  saturdayDelivery?: boolean;
  signatureRequired?: boolean;
  adultSignature?: boolean;
  holdForPickup?: boolean;
  insidePickup?: boolean;
  insideDelivery?: boolean;
  tailgatePickup?: boolean;
  tailgateDelivery?: boolean;
}

export interface IReference {
  referenceName: string;
  referenceValue: string;
}

export interface ICustomsProduct {
  quantity: number;
  description: string;
  hsCode?: string;
  sku?: string;
  catalogueId?: string;
  material?: string;
  audience?: string;
  classificationSource?: string;
  madeIn: string;
  cusma?: boolean;
  section232?: boolean;
  unitPrice: number;
  totalPrice: number;
}

export interface ICustomsInvoice {
  reasonForExport?: string;
  taxType?: string;
  taxId?: string;
  currency?: string;
  totalValue?: number;
  products: ICustomsProduct[];
}

export interface IRate {
  carrierId: string;
  carrierName: string;
  serviceCode: string;
  serviceName: string;
  totalCharge: number;
  currency: string;
  transitDays: number | null;
  transitDaysUnit?: 'business' | 'calendar';
  estimatedDelivery?: string;
  isCheapest?: boolean;
  isFastest?: boolean;
  isBestValue?: boolean;
}

export interface IShipment extends Document {
  shipmentNumber: string;
  customsReview?: { required: boolean; approvedAt?: Date; approvedBy?: string };
  userId?: mongoose.Types.ObjectId;
  guestEmail?: string;
  guestPhone?: string;
  // Guest checkout. Hashes are never selected by default and never returned by any endpoint.
  isGuest?: boolean;
  guestTokenHash?: string;
  recoveryTokens?: { hash: string; expiresAt: Date }[];
  guestRemindersSent?: number;
  // A guest token stops working for a paid, unclaimed shipment after this date (the recovery link still works).
  guestTokenExpiresAt?: Date;
  claimedAt?: Date;
  termsAcceptedAt?: Date;
  weightAdjustmentAgreement?: { acceptedAt: Date; version: string; text: string };
  shipper: IAddress;
  recipient: IAddress;
  parcels: IParcel[];
  packagingType: string;
  shipmentType: 'domestic' | 'international';
  selectedRate: IRate;
  allRates: IRate[];
  pickupDetails?: IPickupDetails;
  specialServices?: ISpecialServices;
  references?: IReference[];
  notifyRecipient?: boolean;
  customsInvoice?: ICustomsInvoice;
  status: ShipmentStatus;
  trackingNumber?: string;
  labelUrl?: string;
  labelBase64?: string;
  documents?: { name: string; base64: string }[];
  netparcelOrderId?: number;
  // Why a paid shipment has no carrier order yet. "rejected" = the carrier answered with an error, so nothing was
  // created and a retry is safe. "uncertain" = no answer (timeout / network), so an order may exist: never retried
  // automatically, because that could book the parcel twice.
  labelFailure?: 'rejected' | 'uncertain';
  labelFailureMessage?: string;
  labelAttempts?: number;
  lastLabelAttemptAt?: Date;
  payment: {
    method?: 'stripe' | 'paypal' | 'wise' | 'remitly';
    status: 'pending' | 'completed' | 'failed' | 'refunded';
    transactionId?: string;
    priceVerified?: boolean;
    stripeIntentId?: string;
    paypalVaultId?: string;
    paypalOrderId?: string;
    refundId?: string;
    refundedAmount?: number;
    amount: number;
    currency: string;
    paidAt?: Date;
    // Display-only card data (brand, last 4, expiry) copied from Stripe after a confirmed payment. Never the full number or CVC.
    cardBrand?: string;
    cardLast4?: string;
    cardExpMonth?: number;
    cardExpYear?: number;
  };
  cancellation?: {
    requestedAt: Date;
    reason: string;
    refundAmount: number;
    processedAt?: Date;
    notes?: string;
    // Cancelled after the booking day: staff ask the carrier first, then refund one of these two amounts.
    needsReview?: boolean;
    ifCarrierRefunds?: number;
    ifCarrierKeeps?: number;
    carrierCost?: number;
    fee?: number;
  };
  statusHistory: Array<{
    status: ShipmentStatus;
    timestamp: Date;
    note?: string;
  }>;
  adminNotes?: string;
  manualPriceOverride?: number;
  createdAt: Date;
  updatedAt: Date;
}

const AddressSchema = new Schema<IAddress>({
  name: { type: String, required: true },
  company: { type: String },
  street: { type: String, required: true },
  street2: { type: String },
  city: { type: String, required: true },
  province: { type: String, required: true },
  postalCode: { type: String, required: function (this: IAddress) { return isPostalRequired(this.country); } },
  country: { type: String, required: true },
  phone: { type: String, required: true },
  email: { type: String },
  isResidential: { type: Boolean, default: false },
  addressType: { type: String, enum: ['consumer', 'business'] },
});

const ParcelSchema = new Schema<IParcel>({
  weight: { type: Number, required: true },
  weightUnit: { type: String, enum: ['kg', 'lbs'], default: 'lbs' },
  length: { type: Number, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  dimensionUnit: { type: String, enum: ['cm', 'in'], default: 'in' },
  description: { type: String, required: true },
  declaredValue: { type: Number },
  insuranceAmount: { type: Number, default: 0 },
  specialHandling: { type: Boolean, default: false },
  freightClass: { type: String },
  quantity: { type: Number, default: 1 },
});

const RateSchema = new Schema<IRate>({
  carrierId: { type: String, required: true },
  carrierName: { type: String, required: true },
  serviceCode: { type: String, required: true },
  serviceName: { type: String, required: true },
  totalCharge: { type: Number, required: true },
  currency: { type: String, default: 'CAD' },
  transitDays: { type: Number },
  transitDaysUnit: { type: String },
  estimatedDelivery: { type: String },
  isCheapest: { type: Boolean },
  isFastest: { type: Boolean },
  isBestValue: { type: Boolean },
});

const PickupDetailsSchema = new Schema<IPickupDetails>({
  method: { type: String, enum: ['schedule_pickup', 'drop_off'], default: 'drop_off' },
  location: { type: String },
  instructions: { type: String },
  pickupDate: { type: String },
  readyHour: { type: String },
  readyMin: { type: String },
  closeHour: { type: String },
  closeMin: { type: String },
}, { _id: false });

const SpecialServicesSchema = new Schema<ISpecialServices>({
  saturdayDelivery: { type: Boolean, default: false },
  signatureRequired: { type: Boolean, default: false },
  adultSignature: { type: Boolean, default: false },
  holdForPickup: { type: Boolean, default: false },
  insidePickup: { type: Boolean, default: false },
  insideDelivery: { type: Boolean, default: false },
  tailgatePickup: { type: Boolean, default: false },
  tailgateDelivery: { type: Boolean, default: false },
}, { _id: false });

const ReferenceSchema = new Schema<IReference>({
  referenceName: { type: String },
  referenceValue: { type: String },
}, { _id: false });

const CustomsProductSchema = new Schema<ICustomsProduct>({
  quantity: { type: Number, required: true },
  description: { type: String, required: true },
  hsCode: { type: String },
  sku: { type: String },
  catalogueId: String, material: String, audience: String, classificationSource: String,
  madeIn: { type: String, required: true },
  cusma: { type: Boolean, default: false },
  section232: { type: Boolean, default: false },
  unitPrice: { type: Number, required: true },
  totalPrice: { type: Number, required: true },
}, { _id: false });

const CustomsInvoiceSchema = new Schema<ICustomsInvoice>({
  reasonForExport: { type: String },
  taxType: { type: String },
  taxId: { type: String },
  currency: { type: String, default: 'CAD' },
  totalValue: { type: Number },
  products: [CustomsProductSchema],
}, { _id: false });

const ShipmentSchema = new Schema<IShipment>(
  {
    shipmentNumber: { type: String, required: true, unique: true },
    customsReview: { required: Boolean, approvedAt: Date, approvedBy: String },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    guestEmail: { type: String },
    guestPhone: { type: String },
    isGuest: { type: Boolean, default: false },
    guestTokenHash: { type: String, select: false },
    recoveryTokens: { type: [{ _id: false, hash: String, expiresAt: Date }], select: false },
    guestRemindersSent: { type: Number, default: 0 },
    guestTokenExpiresAt: { type: Date, select: false },
    claimedAt: { type: Date },
    termsAcceptedAt: { type: Date },
    weightAdjustmentAgreement: {
      acceptedAt: Date,
      version: String,
      text: String,
    },
    shipper: { type: AddressSchema, required: true },
    recipient: { type: AddressSchema, required: true },
    parcels: [ParcelSchema],
    packagingType: { type: String, default: 'My Packaging' },
    shipmentType: { type: String, enum: ['domestic', 'international'], required: true },
    selectedRate: { type: RateSchema, required: true },
    allRates: [RateSchema],
    pickupDetails: { type: PickupDetailsSchema },
    specialServices: { type: SpecialServicesSchema },
    references: [ReferenceSchema],
    notifyRecipient: { type: Boolean, default: true },
    customsInvoice: { type: CustomsInvoiceSchema },
    status: {
      type: String,
      enum: [
        'quote', 'pending_payment', 'paid', 'label_pending', 'label_generated',
        'pickup_scheduled', 'in_transit', 'out_for_delivery',
        'delivered', 'cancelled', 'refund_requested', 'refunded',
      ],
      default: 'quote',
    },
    trackingNumber: { type: String },
    labelUrl: { type: String },
    labelBase64: { type: String },
    documents: { type: [{ _id: false, name: String, base64: String }], select: false },
    netparcelOrderId: { type: Number },
    labelFailure: { type: String, enum: ['rejected', 'uncertain'] },
    labelFailureMessage: { type: String },
    labelAttempts: { type: Number, default: 0 },
    lastLabelAttemptAt: { type: Date },
    payment: {
      method: { type: String, enum: ['stripe', 'paypal', 'wise', 'remitly'] },
      status: { type: String, enum: ['pending', 'completed', 'failed', 'refunded'], default: 'pending' },
      transactionId: { type: String },
      priceVerified: { type: Boolean, default: false },
      stripeIntentId: { type: String },
      paypalVaultId: { type: String, select: false },
      paypalOrderId: { type: String },
      refundId: { type: String },
      refundedAmount: { type: Number },
      amount: { type: Number },
      currency: { type: String, default: 'CAD' },
      paidAt: { type: Date },
      cardBrand: { type: String },
      cardLast4: { type: String },
      cardExpMonth: { type: Number },
      cardExpYear: { type: Number },
    },
    cancellation: {
      requestedAt: { type: Date },
      reason: { type: String },
      refundAmount: { type: Number },
      processedAt: { type: Date },
      notes: { type: String },
      needsReview: { type: Boolean },
      ifCarrierRefunds: { type: Number },
      ifCarrierKeeps: { type: Number },
      carrierCost: { type: Number },
      fee: { type: Number },
    },
    statusHistory: [
      {
        status: { type: String },
        timestamp: { type: Date, default: Date.now },
        note: { type: String },
      },
    ],
    adminNotes: { type: String },
    manualPriceOverride: { type: Number },
  },
  { timestamps: true }
);

ShipmentSchema.pre('save', function (next) {
  if (this.isModified('status')) {
    this.statusHistory.push({ status: this.status, timestamp: new Date() });
  }
  next();
});

// Guest checkout lookups: by token hash (claim/pay) and the unclaimed/unpaid sweeps.
ShipmentSchema.index({ guestTokenHash: 1 }, { sparse: true });
ShipmentSchema.index({ isGuest: 1, userId: 1, 'payment.status': 1, createdAt: 1 });

export default mongoose.model<IShipment>('Shipment', ShipmentSchema);
