/**
 * Read the barcode actually PRINTED on the product from its ShipHero photos.
 *
 * Weston 2026-12-04 (TR-01078, Ginkseng 90ct Bag): "you need to look at the
 * ShipHero images before flagging shipments. This product is labeled with UPC."
 * Preflight had raised UPC_MISMATCH because the ShipHero barcode FIELD held
 * X0058GUJRB (the FNSKU of an old stickered MSKU) while the Amazon listing is
 * UPC 810197342148. The back-of-bag photo in ShipHero shows 0810197342148 —
 * the unit scans as exactly what Amazon wants. The field was stale; the bag
 * was right. A WO was raised for nothing.
 *
 * The photo is the ground truth for what is printed; the field is data entry.
 * So: decode every ShipHero image (zxing-wasm, no network beyond the image),
 * and let barcode checks use what the photo says when it says anything.
 *
 * Fail-OPEN: no images / download error / decoder error / nothing decoded →
 * `printed: []` and the caller falls back to the field (old behaviour).
 */
import { barcodesMatch } from './fba-preflight';

export interface PrintedBarcode { text: string; format: string; image: string }

/** Retail symbologies we trust to be the unit barcode (not QR/Transparency/DataMatrix). */
const UNIT_FORMATS = ['EAN13', 'EAN-13', 'UPCA', 'UPC-A', 'UPCE', 'UPC-E', 'EAN8', 'EAN-8', 'Code128'];

/**
 * Load the decoder with its WASM from node_modules (bundled via vercel.json
 * includeFiles), NOT from zxing-wasm's default jsDelivr URL — a CDN hiccup
 * must not turn into "no barcode read". Cached per warm instance.
 */
let readerPromise: Promise<typeof import('zxing-wasm/reader')> | null = null;
function loadReader(): Promise<typeof import('zxing-wasm/reader')> {
  if (!readerPromise) {
    readerPromise = (async () => {
      const mod = await import('zxing-wasm/reader');
      const { readFile } = await import('node:fs/promises');
      const path = await import('node:path');
      const wasmPath = path.join(process.cwd(), 'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm');
      const bin = await readFile(wasmPath);
      (mod as any).prepareZXingModule({ overrides: { wasmBinary: bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength) }, fireImmediately: true });
      return mod;
    })().catch((e) => { readerPromise = null; throw e; });
  }
  return readerPromise;
}

export async function decodeImageBarcodes(imageUrl: string, fetchImpl: typeof fetch = fetch): Promise<PrintedBarcode[]> {
  const res = await fetchImpl(imageUrl, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`image ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const { readBarcodes } = await loadReader();
  const out = await readBarcodes(buf, { tryHarder: true, formats: ['EAN-13', 'UPC-A', 'UPC-E', 'EAN-8', 'Code128'] as any, maxNumberOfSymbols: 4 });
  return out
    .filter((r: any) => r.isValid !== false && r.text && UNIT_FORMATS.includes(String(r.format)))
    .map((r: any) => ({ text: String(r.text), format: String(r.format), image: imageUrl }));
}

/** Decode all images; one bad image never sinks the rest. Max 6 images. */
export async function readPrintedBarcodes(images: string[], decode: (u: string) => Promise<PrintedBarcode[]> = (u) => decodeImageBarcodes(u)): Promise<{ printed: PrintedBarcode[]; checked: number; errors: number }> {
  const printed: PrintedBarcode[] = []; let errors = 0; let checked = 0;
  for (const u of images.slice(0, 6)) {
    checked++;
    try { printed.push(...(await decode(u))); }
    catch (e: any) { errors++; console.warn(`[printed-barcode] could not decode ${u.split('/').pop()}: ${e?.message || e}`); }
  }
  // de-dupe by normalised value
  const seen = new Set<string>();
  return { printed: printed.filter((p) => { const k = normalise(p.text); if (seen.has(k)) return false; seen.add(k); return true; }), checked, errors };
}

function normalise(s: string): string {
  const t = String(s).trim().toUpperCase();
  return /^\d+$/.test(t) ? t.replace(/^0+/, '') : t;
}

/**
 * Pure. What does the photo say about the unit vs what Amazon requires?
 *  - 'match'     : a printed barcode equals the required one (UPC: digit-equal incl. EAN-13 leading 0; FNSKU: exact)
 *  - 'conflict'  : the photo shows a unit barcode and none of them is the required one
 *  - 'unknown'   : nothing decoded, or no required code to compare against
 */
export function comparePrinted(printed: PrintedBarcode[], required: { upc?: string | null; fnsku?: string | null }): 'match' | 'conflict' | 'unknown' {
  if (!printed.length) return 'unknown';
  if (!required.upc && !required.fnsku) return 'unknown';
  const hit = printed.some((p) =>
    (required.upc && barcodesMatch(p.text, required.upc) === true) ||
    (required.fnsku && p.text.trim().toUpperCase() === String(required.fnsku).trim().toUpperCase()));
  return hit ? 'match' : 'conflict';
}
