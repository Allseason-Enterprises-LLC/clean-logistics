/**
 * Photo-first barcode check (TR-01078, Weston 2026-12-04: "look at the ShipHero images
 * before flagging shipments — this product is labeled with UPC").
 * Run: npx tsx scripts/_test-printed-barcode.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { runPreflight, type PreflightFacts } from '../lib/fba-preflight';
import { comparePrinted, readPrintedBarcodes, decodeImageBarcodes } from '../lib/printed-barcode';

let fails = 0;
const ok = (l: string, c: boolean, x = '') => { if (!c) fails++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };
const SKU = 'CN-CAP-GINSENG-90BG';
const base = (o: Partial<PreflightFacts> = {}): PreflightFacts => ({
  cin7Sku: SKU, quantity: 4760,
  casePack: { caseQuantity: 70, boxLength: 18, boxWidth: 12, boxHeight: 10, boxWeightLbs: 20 }, productNote: 'x',
  lotNumber: '2606199', expirationDate: '2028-08-31',
  amazonMsku: SKU, inboundReady: true, labelOwnerConstraint: 'NONE_ONLY', fnsku: 'B0HDLBJ3N1', shippedBefore: true,
  bulkLots: [{ name: '2606199', availableQty: 5000, expiresAt: '2028-08-31' }], pickableUnits: 0,
  shipheroBarcode: 'X0058GUJRB', amazonUpc: '810197342148', ...o,
});
const codes = (f: PreflightFacts) => runPreflight(f).blockers.map((b) => b.code);

(async () => {
  // TR-01078 exactly as found: field stale (old stickered-MSKU FNSKU), photo shows the real UPC
  ok('🔴 TR-01078: field X0058GUJRB but PHOTO shows 0810197342148 (EAN-13 of UPC) → no UPC_MISMATCH, no WO', !codes(base({ printedBarcodes: ['0810197342148'] })).includes('UPC_MISMATCH'));
  ok('same, before the fix (no photo read) → UPC_MISMATCH (regression baseline)', codes(base({ printedBarcodes: undefined })).includes('UPC_MISMATCH'));
  ok('photo shows a DIFFERENT UPC → still UPC_MISMATCH, and the summary quotes the photo', (() => { const r = runPreflight(base({ printedBarcodes: ['0810197349999'] })); const b = r.blockers.find((x) => x.code === 'UPC_MISMATCH'); return !!b && /photo in ShipHero shows 0810197349999/.test(b.summary); })());
  ok('no readable barcode in photos → falls back to the field (UPC_MISMATCH, summary says no photo was readable)', (() => { const b = runPreflight(base({ printedBarcodes: [] })).blockers.find((x) => x.code === 'UPC_MISMATCH'); return !!b && /no product photo shows a readable barcode/.test(b.summary); })());
  ok('photo verifies the required UPC on a FIRST shipment → no VERIFY_BARCODE_FIRST_SHIPMENT WO either', !codes(base({ shippedBefore: false, shipheroBarcode: '810197342148', printedBarcodes: ['0810197342148'] })).includes('VERIFY_BARCODE_FIRST_SHIPMENT'));
  ok('first shipment with NO readable photo → floor still verifies one unit', codes(base({ shippedBefore: false, shipheroBarcode: '810197342148', printedBarcodes: [] })).includes('VERIFY_BARCODE_FIRST_SHIPMENT'));
  ok('FNSKU listing: photo shows the exact FNSKU → no first-shipment WO', !codes(base({ labelOwnerConstraint: 'SELLER_ONLY', fnsku: 'X0053HCSID', shippedBefore: false, shipheroBarcode: 'X0053HCSID', printedBarcodes: ['X0053HCSID'] })).includes('VERIFY_BARCODE_FIRST_SHIPMENT'));

  ok('comparePrinted: EAN-13 leading 0 equals UPC-A', comparePrinted([{ text: '0810197342148', format: 'EAN13', image: 'a' }], { upc: '810197342148' }) === 'match');
  ok('comparePrinted: FNSKU compared whole (X005CNC45Z ≠ X005CNC45Y)', comparePrinted([{ text: 'X005CNC45Z', format: 'Code128', image: 'a' }], { fnsku: 'X005CNC45Y' }) === 'conflict');
  ok('comparePrinted: nothing decoded → unknown (never a conflict)', comparePrinted([], { upc: '810197342148' }) === 'unknown');

  const r = await readPrintedBarcodes(['bad', 'good'], async (u) => { if (u === 'bad') throw new Error('404'); return [{ text: '0810197342148', format: 'EAN13', image: u }]; });
  ok('one unreadable image does not sink the rest (fail-open per image)', r.printed.length === 1 && r.errors === 1 && r.checked === 2);

  // live decode of the real TR-01078 back-of-bag photo (network; skipped offline)
  if (process.env.SKIP_NET !== '1') {
    try {
      const live = await decodeImageBarcodes('https://duwyfabdq8jo3.cloudfront.net/product-images/95145/383e28311eab2b8d918c0d63fae80f19.jpg');
      ok('LIVE: decoder reads 0810197342148 off the Ginkseng back-of-bag photo, with the WASM loaded from disk', live.some((x) => x.text === '0810197342148'), JSON.stringify(live));
    } catch (e: any) { ok('LIVE decode ran', false, e?.message); }
  }

  const src = fs.readFileSync(path.join(__dirname, '../lib/printed-barcode.ts'), 'utf8');
  ok('WASM is loaded from node_modules (not the jsDelivr CDN at runtime)', src.includes("node_modules/zxing-wasm/dist/reader/zxing_reader.wasm") && src.includes('wasmBinary'));
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
  const need = ['api/cron/reconcile-fba-handoffs.ts', 'api/cron/sync-cin7-las-vegas-transfers.ts', 'api/cron/poll-work-orders.ts', 'api/cin7/transfers/sync-las-vegas.ts', 'api/fba/notify-work-order.ts'];
  ok('every function that runs preflight bundles the WASM (vercel.json includeFiles)', need.every((k) => String(vercel.functions?.[k]?.includeFiles ?? '').includes('zxing_reader.wasm')));
  const sh = fs.readFileSync(path.join(__dirname, '../lib/shiphero-product-data.ts'), 'utf8');
  ok('ShipHero product read asks for images', /barcode\s*\n\s*images \{\s*\n\s*src/.test(sh));

  console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
  if (fails) process.exitCode = 1;
})();
