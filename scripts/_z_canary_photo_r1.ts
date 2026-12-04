/** CANARY (read-only): run the NEW fact-gathering + preflight against TR-01078/01080/01081. No WO, no post, no write. */
import { createClient } from '@supabase/supabase-js';
import { getShipHeroToken } from '../lib/shiphero-product-data';
import { gatherPreflightFacts, hasPriorFbaShipmentRow } from '../lib/fba-preflight-facts';
import { runPreflight } from '../lib/fba-preflight';
import { autoResolveAmazonSku } from '../lib/amazon-auto-map';
(async () => {
  const url = process.env.SUPABASE_URL!, key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const db = createClient(url, key, { auth: { persistSession: false } });
  const readOnlyDb: any = { from: (t: string) => t === 'sku_master' ? { insert: async () => ({ error: null }), select: (...a: any[]) => (db.from(t) as any).select(...a) } : db.from(t) };
  const tok = await getShipHeroToken(url, key, '22e17170-af72-4bf8-b77c-d73c86b06765');
  for (const [tr, sku, qty] of [['TR-01078', 'CN-CAP-GINSENG-90BG', 4760], ['TR-01080', 'CN-CAP-SAFFRON-90BG', 4760], ['TR-01081', 'CN-SGL-SAWPALMETTO-60BG', 3240]] as const) {
    const facts = await gatherPreflightFacts({
      shipheroToken: tok,
      resolveAmazonSku: async (s) => { const { data } = await db.from('sku_master').select('amazon_seller_sku, amazon_asin').eq('cin7_sku', s).limit(1); return data?.[0] ? { amz_sku: data[0].amazon_seller_sku, amz_asin: data[0].amazon_asin } : null; },
      hasPriorShipmentRow: (s) => hasPriorFbaShipmentRow(db, s, tr),
      autoResolve: (s, bc) => autoResolveAmazonSku({ cin7Sku: s, shipheroBarcode: bc, db: readOnlyDb }),
    }, sku, qty);
    const r = runPreflight(facts);
    console.log(`\n${tr} ${sku}\n  field=${facts.shipheroBarcode} photo=${JSON.stringify(facts.printedBarcodes)} msku=${facts.amazonMsku} amazonUpc=${facts.amazonUpc} label=${facts.labelOwnerConstraint} inboundReady=${facts.inboundReady} shippedBefore=${facts.shippedBefore}`);
    console.log(`  → ${r.ok ? 'PASS (would fire)' : 'BLOCKED: ' + r.blockers.map((b) => `${b.code} [${b.summary}]`).join(' | ')}`);
  }
})();
