/**
 * -R<n> MSKU discovery (TR-01080 Saffron, TR-01081 Saw Palmetto — Weston 2026-12-04:
 * "there are Amazon SKUs for these … -R1 skus, please update the system so it can find those")
 * and superseded preflight WOs (TR-01078: photo shows the UPC → WO 189647 not needed).
 * Run: npx tsx scripts/_test-r1-discovery-and-superseded-wo.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { candidateMskus, autoResolveAmazonSku, type AutoMapping } from '../lib/amazon-auto-map';

let fails = 0;
const ok = (l: string, c: boolean, x = '') => { if (!c) fails++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };
const fakeDb: any = { from: () => ({ insert: async () => ({ error: null }) }) };

(async () => {
  ok('candidates: SKU itself first, then -R1/-R2/-R3', JSON.stringify(candidateMskus('CN-CAP-SAFFRON-90BG')) === JSON.stringify(['CN-CAP-SAFFRON-90BG', 'CN-CAP-SAFFRON-90BG-R1', 'CN-CAP-SAFFRON-90BG-R2', 'CN-CAP-SAFFRON-90BG-R3']));
  ok('candidates: an -R2 SKU does not become -R2-R1', candidateMskus('CN-X-R2').every((c) => !/-R\d+-R\d+/.test(c)));

  const listings: Record<string, AutoMapping> = {
    'CN-CAP-SAFFRON-90BG-R1': { msku: 'CN-CAP-SAFFRON-90BG-R1', asin: 'B0HDC972J6', upc: '810197342070', fnsku: 'B0HDC972J6' },
    'CN-SGL-SAWPALMETTO-60BG-R1': { msku: 'CN-SGL-SAWPALMETTO-60BG-R1', asin: 'B0HDCB2RS1', upc: '810197342032', fnsku: 'B0HDCB2RS1' },
  };
  const fetchListing = async (m: string) => listings[m] ?? null;
  const noSearch = async () => [] as AutoMapping[];

  const sf = await autoResolveAmazonSku({ cin7Sku: 'CN-CAP-SAFFRON-90BG', shipheroBarcode: '810197342070', db: fakeDb, fetchListing, searchByUpc: noSearch });
  ok('🔴 TR-01080: CN-CAP-SAFFRON-90BG resolves to -R1 (B0HDC972J6) by UPC match', sf?.amz_sku === 'CN-CAP-SAFFRON-90BG-R1' && sf?.amz_asin === 'B0HDC972J6', JSON.stringify(sf));
  const sp = await autoResolveAmazonSku({ cin7Sku: 'CN-SGL-SAWPALMETTO-60BG', shipheroBarcode: '810197342032', db: fakeDb, fetchListing, searchByUpc: noSearch });
  ok('🔴 TR-01081: CN-SGL-SAWPALMETTO-60BG resolves to -R1 (B0HDCB2RS1) by UPC match', sp?.amz_sku === 'CN-SGL-SAWPALMETTO-60BG-R1', JSON.stringify(sp));

  const wrong = await autoResolveAmazonSku({ cin7Sku: 'CN-CAP-SAFFRON-90BG', shipheroBarcode: '810197349999', db: fakeDb, fetchListing, searchByUpc: noSearch });
  ok('an -R1 whose UPC does NOT match ShipHero is never accepted', wrong === null);

  const viaSearch = await autoResolveAmazonSku({ cin7Sku: 'CN-NEW-THING', shipheroBarcode: '810197340000', db: fakeDb, fetchListing: async () => null,
    searchByUpc: async () => [{ msku: 'CNO-NEWTHING-1', asin: 'B0X', upc: '810197340000', fnsku: 'X00ABC' }] });
  ok('no SKU/-R match but exactly ONE listing carries the UPC → that MSKU', viaSearch?.amz_sku === 'CNO-NEWTHING-1');
  const amb = await autoResolveAmazonSku({ cin7Sku: 'CN-NEW-THING', shipheroBarcode: '810197340000', db: fakeDb, fetchListing: async () => null,
    searchByUpc: async () => [{ msku: 'A', asin: 'B1', upc: '810197340000', fnsku: null }, { msku: 'B', asin: 'B2', upc: '810197340000', fnsku: null }] });
  ok('two listings carry the UPC → ambiguous → null (never guess)', amb === null);
  const fbm = await autoResolveAmazonSku({ cin7Sku: 'CN-NEW-THING', shipheroBarcode: '810197340000', db: fakeDb, fetchListing: async () => null,
    searchByUpc: async () => [{ msku: 'CN-NEW-THING-FBM-1', asin: 'B1', upc: '810197340000', fnsku: null }] });
  ok('an FBM listing found by UPC is never used for FBA', fbm === null);

  const rec = fs.readFileSync(path.join(__dirname, '../lib/fba-reconciler.ts'), 'utf8');
  ok('🔴 superseded WO: only PREFLIGHT WOs (reason starts preflight:) are auto-released — never kit/assembly', rec.includes("String(wo.reason || '').startsWith('preflight:')"));
  ok('superseded WO check uses a DRY-RUN preflight (no new WO / post / hold while deciding)', rec.includes('{ dryRun: true }') && rec.includes('Decide only — no work order, no channel post, no hold write'));
  ok('released WO is kept for audit (superseded_work_orders), and the floor is told to CANCEL (not Complete) once', rec.includes('superseded_work_orders') && rec.includes('please cancel WO') && rec.includes('(Cancel, not Complete)'));
  ok('dry-run preflight includes autoResolve (else every -R1/unmapped SKU reads NO_AMAZON_MAPPING)', /if \(opts\.dryRun\)[\s\S]{0,900}autoResolve: \(s, bc\) => autoResolveAmazonSku/.test(rec));
  ok('canceled/closed WOs are not re-examined', rec.includes('!isTerminalWo(wo.status)'));

  console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
  if (fails) process.exitCode = 1;
})();
