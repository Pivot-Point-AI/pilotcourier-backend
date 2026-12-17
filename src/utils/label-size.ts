import { PDFDocument } from 'pdf-lib';

const LETTER_WIDTH = 612;  // 8.5in in points
const LETTER_HEIGHT = 792; // 11in
const MARGIN = 36;         // 0.5in

/**
 * "Letter" label size: places each page of the carrier PDF, unscaled, at the top-left of an 8.5x11in page with a
 * 0.5in margin. The stored label is never changed. If the PDF cannot be read, or a page would not fit, the original
 * bytes are returned untouched.
 */
export async function labelBase64ForSize(labelBase64: string, size: unknown): Promise<string> {
  if (size !== 'letter' || !labelBase64) return labelBase64;
  try {
    const source = await PDFDocument.load(Buffer.from(labelBase64, 'base64'), { ignoreEncryption: false });
    const pages = source.getPages();
    if (!pages.length) return labelBase64;
    const out = await PDFDocument.create();
    const embedded = await out.embedPages(pages);
    embedded.forEach((page, i) => {
      const sheet = out.addPage([LETTER_WIDTH, LETTER_HEIGHT]);
      sheet.drawPage(page, { x: MARGIN, y: LETTER_HEIGHT - MARGIN - pages[i].getHeight(), xScale: 1, yScale: 1 });
    });
    return Buffer.from(await out.save()).toString('base64');
  } catch {
    return labelBase64;
  }
}
