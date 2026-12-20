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

  // Weston 2026-12-08 (TR-01101): "If there's an R1 or an R2 SKU, that's the correct SKU on amazon."
  // The ShipHero barcode field held the OLD listing's FNSKU (X005DWEQVF) — the only -R listing wins anyway.
  const gly = await autoResolveAmazonSku({ cin7Sku: 'CN-SGL-GLYNACMITO-90BG', shipheroBarcode: 'X005DWEQVF', db: fakeDb, searchByUpc: noSearch,
    fetchListing: async (m: string) => (m === 'CN-SGL-GLYNACMITO-90BG-R1' ? { msku: m, asin: 'B0HBRT3T2B', upc: '810197341837', fnsku: 'B0HBRT3T2B' } : null) });
  ok('🔴 TR-01101: only -R1 live → accepted even though ShipHero barcode is a stale FNSKU', gly?.amz_sku === 'CN-SGL-GLYNACMITO-90BG-R1' && gly?.amz_asin === 'B0HBRT3T2B', JSON.stringify(gly));
  const wrong = await autoResolveAmazonSku({ cin7Sku: 'CN-CAP-SAFFRON-90BG', shipheroBarcode: '810197349999', db: fakeDb, fetchListing, searchByUpc: noSearch });
  ok('single -R1 with non-matching barcode → still the -R1 (owner rule)', wrong?.amz_sku === 'CN-CAP-SAFFRON-90BG-R1');
  const two = await autoResolveAmazonSku({ cin7Sku: 'CN-Z', shipheroBarcode: '810197349999', db: fakeDb, searchByUpc: noSearch,
    fetchListing: async (m: string) => (/-R[12]$/.test(m) ? { msku: m, asin: 'B' + m, upc: '810197340001', fnsku: null } : null) });
  ok('🔴 TWO revisions live (-R1 and -R2) and neither matches → ambiguous, never guesses', two === null);
  const plain = await autoResolveAmazonSku({ cin7Sku: 'CN-P', shipheroBarcode: '810197349999', db: fakeDb, searchByUpc: noSearch,
    fetchListing: async (m: string) => (m === 'CN-P' ? { msku: m, asin: 'BP', upc: '810197340001', fnsku: null } : m === 'CN-P-R1' ? { msku: m, asin: 'BPR', upc: '810197340002', fnsku: null } : null) });
  ok('plain SKU listing exists with a barcode conflict → owner rule does NOT apply (conflict stays a conflict)', plain === null);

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

  // TR-01244 (12/18–12/20): 43 stock WOs created + "superseded" in a loop.
  ok('🔴 dry-run treats a failed/absent stock read as UNKNOWN (retry), never as "passes"', /stockReadFailed \|\| !Array\.isArray\(facts\.bulkLots\)\) unknown = true/.test(rec) && /if \(unknown\) return \{ gated: true, hold: 'retry'/.test(rec));
  const facts = fs.readFileSync(path.join(__dirname, '../lib/fba-preflight-facts.ts'), 'utf8');
  ok('lot-breakdown failure is recorded as stockReadFailed', /catch \(e: any\) \{\s*facts\.stockReadFailed = true;/.test(facts));
  const { supersedeLooping } = await import('../lib/fba-reconciler');
  const now = Date.parse('2026-12-20T02:00:00Z');
  const s = (r: string, at: string) => ({ reason: r, superseded_at: at });
  const wo = { reason: 'preflight:STOCK_NOT_IN_BULK' };
  ok('🔴 loop breaker: 2 same-reason supersedes in 24h → stop superseding', supersedeLooping({ superseded_work_orders: [s(wo.reason, '2026-12-20T00:30:00Z'), s(wo.reason, '2026-12-20T01:30:00Z')] }, wo, now) === true);
  ok('loop breaker: 1 recent supersede → still allowed', supersedeLooping({ superseded_work_orders: [s(wo.reason, '2026-12-20T01:30:00Z')] }, wo, now) === false);
  ok('loop breaker: old (>24h) or different-reason supersedes do not count', supersedeLooping({ superseded_work_orders: [s(wo.reason, '2026-12-18T00:00:00Z'), s(wo.reason, '2026-12-18T01:00:00Z'), s('preflight:UPC_MISMATCH', '2026-12-20T01:00:00Z')] }, wo, now) === false);
  ok('loop breaker wired into the supersede condition', rec.includes('!supersedeLooping(row.request_payload, wo)'));

  console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
  if (fails) process.exitCode = 1;
})();
