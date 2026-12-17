import axios, { AxiosInstance } from 'axios';
import logger from '../utils/logger';

// ─── netParcel JSON API types ────────────────────────────────────────────────

interface NpAddress {
  country: string;
  postal_code: string;
  province: string;
  city: string;
  name: string;
  address1: string;
  address2?: string | null;
  address3?: string | null;
  phone?: string | null;
  fax?: string | null;
  address_type?: string | null;
  company_name?: string | null;
  email?: string;
}

interface NpPackage {
  length: number;
  width: number;
  height: number;
  weight: number;
  insurance_amount?: number;
  description?: string;
  freight_class?: string;
  nmfc_code?: string;
  type?: string;
  special_handling?: boolean;
}

interface NpPackagingInformation {
  packaging_type: string;
  uom?: 'I' | 'M';
  packages: NpPackage[];
}

interface NpRateRequest {
  rate: {
    shipper_type?: 'consumer' | 'business';
    consignee_type?: 'consumer' | 'business';
    // Not in the v2.2 guide's rate section, but netParcel honours it: a future pickup date changes
    // the price (e.g. UPS pickup charge), exactly as the Rate & Ship form's Pick Up Date does.
    ship_date?: string;
    origin: NpAddress;
    destination: NpAddress;
    items?: any[];
    packaging_information: NpPackagingInformation;
    breakdown_rates?: boolean;
    pick_up?: any;
    special_services?: Record<string, any>;
  };
}

interface NpRate {
  service_name: string;
  service_code: string;
  total_price: string;
  currency: string;
  min_delivery_date?: string;
  max_delivery_date?: string;
  tariff_price?: string;
  mode?: string;
}

// netParcel rates an Envelope as an envelope only within its limit (0.45 kg / 1 lb); heavier, it is priced as a
// parcel and the envelope-only services disappear. Envelopes carry documents, so they are always sent at the limit.
export const ENVELOPE_MAX_WEIGHT = { M: 0.45, I: 1 } as const;
export const envelopePackage = <T extends object>(base: T, uom: 'I' | 'M') => {
  // Saved parcels are Mongoose subdocuments; spreading one directly drops its fields
  const plain: T = typeof (base as any)?.toObject === 'function' ? (base as any).toObject() : base;
  return { ...plain, length: 1, width: 1, height: 1, weight: ENVELOPE_MAX_WEIGHT[uom] };
};

// customs_invoice per netParcel JSON API Developer Guide v2.2 (items / harmonized_code / origin_country_code).
// Tax type codes follow netParcel's own Rate & Ship form.
export const CUSTOMS_EXPORT_REASONS = ['Sale', 'Sample', 'Repair', 'Gift', 'Return', 'Other'];
// netParcel's own Rate & Ship form never asks for a reason for export, but the API requires one for
// international non-document shipments, so the customer isn't asked either and Sale is sent.
export const DEFAULT_EXPORT_REASON = 'Sale';

// CUSMA (Canada-United States-Mexico Agreement) preferential tariff treatment only applies to goods
// originating in one of these three countries; matches the frontend's booking form gate.
export const CUSMA_COUNTRIES = ['US', 'CA', 'MX'];
export const CUSTOMS_TAX_TYPES = ['EIN', 'GBVAT', 'IOSS', 'SSN', 'VAT', 'VOEC'];

interface NpCustomsInvoice {
  reason_for_export: string;
  invoice_currency: string;
  // Duties and taxes are billed to the receiver (netParcel's own default). The API rejects an international
  // order with "Unable to process JSON Ship Request" unless this and a weight on every item are present.
  bill_to: 'Consignee';
  tax_type?: string;
  tax_id?: string;
  items: Array<{
    description: string;
    harmonized_code?: string;
    sku?: string;
    origin_country_code: string;
    quantity: number;
    unit_price: number;
    weight: number;
    weightUnit: 'kgs' | 'lbs';
    cusma: boolean;
    section232: boolean;
  }>;
}

interface NpShipRequest {
  ship: {
    shipper_type?: 'consumer' | 'business';
    consignee_type?: 'consumer' | 'business';
    origin: NpAddress;
    destination: NpAddress & { email?: string; send_email_confirmation?: boolean };
    service: { service_code: number | string; service_name?: string };
    ship_date: string;
    packaging_information: NpPackagingInformation;
    references?: Array<{ reference_name: string; reference_value: string }>;
    generate_label?: boolean;
    special_services?: Record<string, any>;
    customs_invoice?: NpCustomsInvoice;
    pick_up?: any;
  };
}

interface NpShipResponse {
  shipment: {
    charges: Array<{ charge_name: string; charge_code: string; charge_amount: number }>;
    master_tracking_num: string;
    total_price: number;
    documents: Array<{ document_name: string; base64_encoded_string: string }>;
    service_name: string;
    service_code: string;
    currency: string;
    order_id: number;
    tracking_url: string;
    status: { status_name: string };
    packaging_information?: any;
  };
}

interface NpCancelResponse {
  shipment: {
    status: string;
    order_id: number;
  };
  errorMessages?: string[];
}

interface NpOrderResponse {
  order: {
    charges: Array<{ charge_name: string; charge_code: string; charge_amount: number }>;
    master_tracking_num: string;
    total_price: number;
    documents: Array<{ document_name: string; base64_encoded_string: string }>;
    service_name: string;
    service_code: string;
    currency: string;
    order_id: number;
    tracking_url: string;
    status: { status_name: string };
  };
}

// ─── Service ─────────────────────────────────────────────────────────────────

class NetParcelService {
  private client: AxiosInstance;
  private username: string;
  private password: string;

  constructor() {
    this.username = process.env.NETPARCEL_USERNAME || '';
    this.password = process.env.NETPARCEL_PASSWORD || '';
    const baseUrl = process.env.NETPARCEL_API_URL || 'https://test.netparcel.com';

    this.client = axios.create({
      baseURL: baseUrl,
      headers: {
        'Content-Type': 'application/json',
        API_USERNAME: this.username,
        API_PASSWORD: this.password,
      },
      timeout: 30000,
    });
  }

  async getRates(data: NpRateRequest): Promise<NpRate[]> {
    try {
      logger.info(`netParcel request to ${this.client.defaults.baseURL}/fetch_rates`);
      logger.info(`netParcel auth: user="${this.username}" pass="${this.password ? '***set***' : 'MISSING'}"`);
      const response = await this.client.post('/fetch_rates', data);
      logger.info(`netParcel raw response status: ${response.status}`);
      logger.info(`netParcel raw response keys: ${Object.keys(response.data || {}).join(', ')}`);
      logger.info(`netParcel raw response: ${JSON.stringify(response.data).slice(0, 500)}`);
      const rates: NpRate[] = response.data?.rates || [];
      const errors = response.data?.errors || [];

      if (errors.length) {
        errors.forEach((e: any) => logger.warn(`netParcel error: ${e.errorMessage}`));
      }
      if (!rates.length) {
        logger.warn('No rates returned from netParcel for given shipment details');
        const messages: string[] = [...new Set<string>(errors.map((e: any) =>
          typeof e.errorMessage === 'string' ? e.errorMessage.trim().slice(0, 500) : '').filter(Boolean))].slice(0, 5);
        if (messages.length) throw Object.assign(new Error(messages.join(' ')), { statusCode: 422, carrierErrors: messages });
      }

      return rates;
    } catch (error: any) {
      if (error.statusCode === 422) throw error;
      if ([400, 422].includes(error?.response?.status) && Array.isArray(error.response.data?.errors)) {
        const messages: string[] = [...new Set<string>(error.response.data.errors.map((e: any) =>
          typeof e.errorMessage === 'string' ? e.errorMessage.trim().slice(0, 500) : '').filter(Boolean))].slice(0, 5);
        if (messages.length) throw Object.assign(new Error(messages.join(' ')), { statusCode: 422, carrierErrors: messages });
      }
      logger.error(`netParcel getRates error status: ${error?.response?.status}`);
      logger.error(`netParcel getRates error data: ${JSON.stringify(error?.response?.data || error.message)}`);
      throw new Error(error?.response?.data?.message || 'Failed to fetch shipping rates');
    }
  }

  async createShipment(data: NpShipRequest): Promise<NpShipResponse['shipment']> {
    try {
      const response = await this.client.post('/shipping_service', data);
      const created = response.data?.shipment;
      if (!created?.order_id) {
        // netParcel answers HTTP 200 with errors[] when it refuses the order: nothing was booked.
        const messages: string[] = [...new Set<string>((response.data?.errors || []).map((e: any) =>
          typeof e?.errorMessage === 'string' ? e.errorMessage.trim().slice(0, 500) : '').filter(Boolean))].slice(0, 5);
        throw Object.assign(new Error(messages.join(' ') || 'netParcel did not return a booking.'), { outcome: 'rejected' });
      }
      return created;
    } catch (error: any) {
      logger.error('netParcel createShipment error:', error?.response?.data || error.message);
      if (error?.outcome) throw error;
      const status = Number(error?.response?.status);
      // A 4xx answer means the order was refused. A timeout, a dropped connection or a 5xx may have booked it.
      const outcome = status >= 400 && status < 500 ? 'rejected' : 'uncertain';
      throw Object.assign(new Error((error?.response?.data?.errors || []).map((e: any) => e?.errorMessage).filter(Boolean).join(' ') || error?.response?.data?.message || 'Failed to create shipment with netParcel'), { outcome });
    }
  }

  async cancelShipment(orderId: number): Promise<NpCancelResponse> {
    try {
      const response = await this.client.post('/shipping_service', {
        cancel: { order_id: orderId },
      });
      return response.data;
    } catch (error: any) {
      logger.error('netParcel cancelShipment error:', error?.response?.data || error.message);
      throw new Error(error?.response?.data?.message || 'Failed to cancel shipment');
    }
  }

  async getOrder(orderId: number, trackingNumber?: string): Promise<NpOrderResponse['order']> {
    try {
      const payload: any = { order: { order_id: orderId } };
      if (trackingNumber) payload.order.tracking_number = trackingNumber;

      const response = await this.client.post('/shipping_service', payload);
      return response.data?.order;
    } catch (error: any) {
      logger.error('netParcel getOrder error:', error?.response?.data || error.message);
      throw new Error(error?.response?.data?.message || 'Failed to retrieve order information');
    }
  }

  /** The whole order answer exactly as netParcel sends it (getOrder keeps only `order`). Read-only; used by staff tooling. */
  async getOrderRaw(orderId: number, trackingNumber?: string): Promise<any> {
    try {
      const payload: any = { order: { order_id: orderId } };
      if (trackingNumber) payload.order.tracking_number = trackingNumber;
      const response = await this.client.post('/shipping_service', payload);
      return response.data;
    } catch (error: any) {
      logger.error('netParcel getOrderRaw error:', error?.response?.data || error.message);
      throw new Error(error?.response?.data?.message || 'Failed to retrieve order information');
    }
  }

  // ── Helpers to build API payloads from internal models ───────────────────

  buildAddress(addr: {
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
  }, addressType?: string): NpAddress {
    return {
      country: addr.country,
      postal_code: addr.postalCode,
      province: addr.province,
      city: addr.city,
      name: addr.name,
      address1: addr.street,
      address2: addr.street2 || null,
      phone: addr.phone,
      company_name: addr.company || null,
      address_type: addressType || null,
      fax: null,
      address3: null,
      email: addr.email,
    };
  }

  buildPackagingInformation(
    parcels: Array<{
      weight: number;
      weightUnit: string;
      length: number;
      width: number;
      height: number;
      dimensionUnit: string;
      description: string;
      declaredValue?: number;
      insuranceAmount?: number;
      specialHandling?: boolean;
      freightClass?: string;
    }>,
    packagingType = 'My Packaging',
  ): NpPackagingInformation {
    // Determine uom from first parcel's units
    const firstParcel = parcels[0];
    const uom = firstParcel?.weightUnit === 'lbs' ? 'I' : 'M';
    // Ship the envelope exactly as it was quoted (see ENVELOPE_MAX_WEIGHT)
    const rows = packagingType === 'Envelope' && firstParcel ? [envelopePackage(firstParcel, uom)] : parcels;

    return {
      packaging_type: packagingType,
      uom,
      packages: rows.map((p) => ({
        length: p.length,
        width: p.width,
        height: p.height,
        weight: p.weight,
        insurance_amount: p.insuranceAmount ?? p.declaredValue ?? 0,
        description: p.description || 'Package',
        special_handling: !!p.specialHandling,
        ...(packagingType === 'Pallet' && p.freightClass ? { freight_class: String(p.freightClass) } : {}),
      })),
    };
  }

  /**
   * An international envelope (documents) has no customs form from the customer, but Canada Post still refuses a
   * booking without one line of customs description (error 1151). One line "Documents" is sent for it.
   */
  buildDocumentCustomsInvoice(shipperCountry: string, weight: { total: number; unit: 'kg' | 'lbs' }, currency = 'CAD'): NpCustomsInvoice {
    return {
      reason_for_export: 'Other',
      invoice_currency: currency,
      bill_to: 'Consignee',
      items: [{
        description: 'Documents',
        origin_country_code: shipperCountry || 'CA',
        quantity: 1,
        unit_price: 0,
        weight: Math.max(0.01, Math.round((weight.total || 0) * 100) / 100),
        weightUnit: weight.unit === 'lbs' ? 'lbs' : 'kgs',
        cusma: false,
        section232: false,
      }],
    };
  }

  buildCustomsInvoice(invoice: {
    reasonForExport?: string;
    currency?: string;
    taxType?: string;
    taxId?: string;
    products: Array<{
      quantity: number;
      description: string;
      hsCode?: string;
      sku?: string;
      madeIn: string;
      cusma?: boolean;
      section232?: boolean;
      unitPrice: number;
    }>;
  }, shipmentWeight?: { total: number; unit: 'kg' | 'lbs' }): NpCustomsInvoice {
    // The customer enters no per-item weight, so the parcel weight is shared across the product lines.
    // The printed customs invoice shows the shipment's own total weight, not these figures.
    const lines = Math.max(1, (invoice.products || []).length);
    const itemWeight = Math.max(0.01, Math.round(((shipmentWeight?.total || 0) / lines) * 100) / 100);
    const weightUnit = shipmentWeight?.unit === 'lbs' ? 'lbs' : 'kgs';
    const taxType = invoice.taxType && CUSTOMS_TAX_TYPES.includes(invoice.taxType) ? invoice.taxType : undefined;
    return {
      reason_for_export: invoice.reasonForExport || DEFAULT_EXPORT_REASON,
      invoice_currency: invoice.currency || 'CAD',
      bill_to: 'Consignee',
      ...(taxType ? { tax_type: taxType } : {}),
      ...(taxType && invoice.taxId ? { tax_id: invoice.taxId } : {}),
      items: (invoice.products || []).map((p) => ({
        description: p.description,
        ...(p.hsCode ? { harmonized_code: p.hsCode } : {}),
        ...(p.sku ? { sku: p.sku } : {}),
        origin_country_code: p.madeIn,
        quantity: p.quantity,
        unit_price: p.unitPrice,
        weight: itemWeight,
        weightUnit,
        // Never forward a CUSMA claim for goods not Made In the US/Canada/Mexico, even if a client sent one
        cusma: CUSMA_COUNTRIES.includes(p.madeIn) && !!p.cusma,
        section232: !!p.section232,
      })),
    };
  }
}

export { NpRate, NpShipResponse };
export default new NetParcelService();
