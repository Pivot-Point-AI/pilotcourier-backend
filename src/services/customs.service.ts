import items from '../data/customs-items.json';
import { normalizeHsCode, hasTenDigits } from '../utils/hs-code';
export interface CatalogueItem { id: string; name: string; keywords: string[]; hsCode: string; material?: string; audience?: string; verifiedSource: string; verifiedAt: string }
// Populate only from the client's verified list. No speculative classifications.
export const catalogue = (items as CatalogueItem[]).filter(i => i.verifiedSource && i.verifiedAt && normalizeHsCode(i.hsCode) && hasTenDigits(i.hsCode));
export function classifyProducts(products: any[]): boolean {
  let review = false;
  for (const product of products) {
    const item = catalogue.find(i => i.id === product.catalogueId);
    if (item && (!item.material || item.material === product.material) && (!item.audience || item.audience === product.audience)) {
      product.hsCode = normalizeHsCode(item.hsCode);
      product.classificationSource = 'catalogue';
    } else {
      product.hsCode = normalizeHsCode(product.hsCode) || undefined;
      product.catalogueId = undefined;
      product.classificationSource = product.hsCode ? 'customer' : 'staff_review';
      review = true;
    }
  }
  return review;
}
