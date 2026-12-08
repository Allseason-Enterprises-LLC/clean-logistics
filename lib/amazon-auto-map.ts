/**
 * Auto-resolve an Amazon MSKU for a CIN7 SKU from Amazon's OWN records when
 * sku_master has no row — the fix for "No Amazon MSKU mapped" holds that a
 * human then clears by reading the listings report and typing the same thing
 * back in (TR-00484/00489/00508/00497..00501, 2026-10-01..03).
 *
 * Rule (Weston: match by ASIN + UPC, never by name):
 *   1. Listings API: does Amazon have an offer whose seller SKU == the CIN7 SKU?
 *      (Clean Nutra's newer listings are created with MSKU = CIN7 SKU.)
 *   2. If yes, read its UPC/EAN and compare to the ShipHero product barcode
 *      (digits-only, EAN leading 0 == UPC-A). Match → accept; record the row in
 *      sku_master (verified=false, notes say how) so the next tick is a plain
 *      lookup; mismatch → do NOT accept (that's the UPC_MISMATCH conflict; the
 *      floor WO handles it) → return null.
 *   3. No such offer → null → marketing hold as before.
 *
 * Nothing here guesses by name. Fail-open to null on any API/DB error.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { callAmazonSpApi } from './amazon-sp-api-client';
import { barcodesMatch } from './fba-preflight';

export const SELLER_ID = 'A2JBR7QMN8UCHF';
const MARKETPLACE_ID = 'ATVPDKIKX0DER';

export interface AutoMapping { msku: string; asin: string | null; upc: string | null; fnsku: string | null }

/**
 * Pure: exact FNSKU compare (case-insensitive, trimmed).
 *
 * ⚠️ Do NOT route FNSKUs through `barcodesMatch` — that strips non-digits and
 * leading zeros, so `X005CNC45Z` collapses to `5` and would "match" any other
 * FNSKU with a single 5 in it. FNSKUs are alphanumeric identifiers and must be
 * compared whole.
 */
export function fnskusMatch(a: string | null | undefined, b: string | null | undefined): boolean | undefined {
  const na = String(a ?? '').trim().toUpperCase(); const nb = String(b ?? '').trim().toUpperCase();
  if (!na || !nb) return undefined;
  return na === nb;
}

/**
 * Pure: does Amazon's listing for this MSKU identify the same physical product
 * as ShipHero?
 *
 * ShipHero's barcode field carries **either** the product's UPC **or** its
 * Amazon FNSKU, depending on how the product was set up — Weston 2026-10-07:
 * *"in many scenarios we're using FNSKU so if the FNSKU matches then we should
 * be using that."* An FNSKU match is a STRONGER identity proof than a UPC match
 * (it is Amazon's own per-offer identifier), so either one accepts.
 *
 * Only a barcode that matches NEITHER — while we have something to compare it
 * against — is a genuine conflict. Before this, an FNSKU in the barcode field
 * was read as a UPC conflict and parked the transfer on a marketing hold for a
 * listing that was never broken (TR-00517/00518/00519, 2PK/3PK/4PK).
 */
export function acceptAutoMapping(
  listingUpc: string | null | undefined,
  listingFnsku: string | null | undefined,
  shipheroBarcode: string | null | undefined,
): 'accept' | 'conflict' | 'unverifiable' {
  const byUpc = barcodesMatch(listingUpc, shipheroBarcode);
  if (byUpc === true) return 'accept';
  const byFnsku = fnskusMatch(listingFnsku, shipheroBarcode);
  if (byFnsku === true) return 'accept';
  // Conflict only if at least one comparison was actually possible and failed.
  if (byUpc === false || byFnsku === false) return 'conflict';
  return 'unverifiable';
}

export async function fetchListingByMsku(msku: string, api: typeof callAmazonSpApi = callAmazonSpApi): Promise<AutoMapping | null> {
  try {
    const r = await api<any>({
      method: 'GET', region: 'na',
      path: `/listings/2021-08-01/items/${SELLER_ID}/${encodeURIComponent(msku)}`,
      query: { marketplaceIds: MARKETPLACE_ID, includedData: 'summaries,attributes,fulfillmentAvailability' },
    });
    const d = r.data ?? r;
    const s = (d.summaries || [])[0];
    if (!s) return null;
    const ids: any[] = d.attributes?.externally_assigned_product_identifier || [];
    const upc = ids.find((i) => /^(upc|ean|gtin)$/i.test(i.type))?.value ?? null;
    // FNSKU lives on summaries[0].fnSku. `fulfillmentAvailability` entries come
    // back as bare {fulfillmentChannelCode:'AMAZON_NA'} with NO fnSku key, so
    // reading it from there always yielded null and the FNSKU comparison below
    // could never fire (verified live on all 5 NMN multi-packs 2026-10-07).
    const fnsku = s.fnSku
      ?? (d.fulfillmentAvailability || []).find((f: any) => f.fulfillmentChannelCode === 'AMAZON_NA')?.fnSku
      ?? null;
    return { msku, asin: s.asin ?? null, upc, fnsku };
  } catch (err: any) {
    if (err?.status === 404) return null;
    console.warn(`[auto-map] Listings API for ${msku} inconclusive (${err?.status ?? ''} ${err?.message ?? err})`);
    return null;
  }
}

/**
 * Candidate MSKUs for a CIN7 SKU, in order: the SKU itself, then the `-R<n>`
 * relaunch aliases. Weston 2026-12-04 (TR-01080 Saffron, TR-01081 Saw Palmetto):
 * "There are Amazon SKUs for these … I believe they are -R1 skus, please update
 * the system so it can find those." Both live as `<SKU>-R1` with the same UPC as
 * ShipHero; the plain SKU 404s. The UPC/FNSKU check still decides acceptance.
 */
export function candidateMskus(cin7Sku: string): string[] {
  const base = cin7Sku.replace(/-R\d+$/i, '');
  return [cin7Sku, ...[1, 2, 3].map((n) => `${base}-R${n}`)].filter((v, i, a) => a.indexOf(v) === i);
}

/** Every listing on our seller account carrying this UPC (Listings searchListingsItems). Fail-open → []. */
export async function searchListingsByUpc(upc: string, api: typeof callAmazonSpApi = callAmazonSpApi): Promise<AutoMapping[]> {
  const digits = String(upc || '').replace(/\D/g, '');
  if (digits.length < 12) return []; // not a UPC/EAN (e.g. an X00… FNSKU)
  try {
    const r = await api<any>({ method: 'GET', region: 'na', path: `/listings/2021-08-01/items/${SELLER_ID}`,
      query: { marketplaceIds: MARKETPLACE_ID, identifiers: digits.slice(-12), identifiersType: 'UPC', includedData: 'summaries,attributes', pageSize: '20' } });
    return ((r.data ?? r)?.items ?? []).map((it: any) => {
      const s = it.summaries?.[0] ?? {};
      const ids: any[] = it.attributes?.externally_assigned_product_identifier || [];
      return { msku: String(it.sku), asin: s.asin ?? null, upc: ids.find((i) => /^(upc|ean|gtin)$/i.test(i.type))?.value ?? digits.slice(-12), fnsku: s.fnSku ?? null };
    });
  } catch (e: any) { console.warn(`[auto-map] UPC search ${digits} inconclusive (${e?.status ?? ''} ${e?.message ?? e})`); return []; }
}

export async function autoResolveAmazonSku(args: {
  cin7Sku: string;
  shipheroBarcode: string | null | undefined;
  db: SupabaseClient;
  fetchListing?: typeof fetchListingByMsku;
  searchByUpc?: typeof searchListingsByUpc;
}): Promise<{ amz_sku: string; amz_asin: string | null; amz_fnsku: string | null } | null> {
  let listing: AutoMapping | null = null;
  // 1) the SKU itself, then -R1/-R2/-R3 — first one whose UPC/FNSKU matches ShipHero wins
  const revisionHits: AutoMapping[] = [];
  for (const cand of candidateMskus(args.cin7Sku)) {
    let l: AutoMapping | null = null;
    try { l = await (args.fetchListing ?? fetchListingByMsku)(cand); }
    catch (e: any) { console.warn(`[auto-map] ${cand}: listing lookup threw (${e?.message || e})`); continue; }
    if (l && acceptAutoMapping(l.upc, l.fnsku, args.shipheroBarcode) === 'accept') { listing = l; break; }
    if (l && cand !== args.cin7Sku && /-R\d+$/i.test(cand)) revisionHits.push(l);
    if (l && !listing) listing = l; // remember for the conflict log below
  }
  // 1b) Weston 2026-12-08 (TR-01101 GlyNAC, after TR-00985/01048/01080/01081):
  //     "If there's an R1 or an R2 SKU, that's the correct SKU on amazon." A -R<n>
  //     listing exists ONLY because the original was relaunched; the ShipHero
  //     barcode field often still holds the OLD listing's FNSKU (X005DWEQVF vs
  //     UPC 810197341837 on -R1). So: when the plain SKU has no listing and
  //     EXACTLY ONE -R<n> listing exists, accept it regardless of the barcode
  //     field. The unit-barcode check still runs in preflight (photo / WO).
  //     Two revisions live at once → ambiguous → hold (never guess).
  const plainHasListing = listing?.msku === args.cin7Sku;
  if ((!listing || acceptAutoMapping(listing.upc, listing.fnsku, args.shipheroBarcode) !== 'accept') && !plainHasListing && revisionHits.length === 1) {
    listing = revisionHits[0];
    console.log(`[auto-map] ${args.cin7Sku}: plain SKU has no Amazon listing; the only revision listing is ${listing.msku} → accepting it (owner rule: -R1/-R2 is the correct Amazon SKU)`);
    return recordMapping(args, listing, `owner rule (-R revision is the live listing); ShipHero barcode ${args.shipheroBarcode ?? '?'} not compared`);
  }
  if (revisionHits.length > 1 && !plainHasListing && (!listing || acceptAutoMapping(listing.upc, listing.fnsku, args.shipheroBarcode) !== 'accept')) {
    console.warn(`[auto-map] ${args.cin7Sku}: ${revisionHits.length} revision listings live (${revisionHits.map((h) => h.msku).join(', ')}) — ambiguous, not auto-mapping`);
    return null;
  }
  // 2) still nothing accepted → any listing carrying our UPC, but ONLY if exactly one FBA-able MSKU
  if (!listing || acceptAutoMapping(listing.upc, listing.fnsku, args.shipheroBarcode) !== 'accept') {
    const hits = (await (args.searchByUpc ?? searchListingsByUpc)(String(args.shipheroBarcode ?? ''))).filter((h) => !/-FBM|-FMB/i.test(h.msku));
    if (hits.length === 1 && acceptAutoMapping(hits[0].upc, hits[0].fnsku, args.shipheroBarcode) === 'accept') listing = hits[0];
    else if (hits.length > 1) { console.warn(`[auto-map] ${args.cin7Sku}: ${hits.length} listings carry UPC ${args.shipheroBarcode} (${hits.map((h) => h.msku).join(', ')}) — ambiguous, not auto-mapping`); return null; }
  }
  if (!listing) return null;
  const verdict = acceptAutoMapping(listing.upc, listing.fnsku, args.shipheroBarcode);
  if (verdict !== 'accept') {
    console.warn(`[auto-map] ${args.cin7Sku}: Amazon has an offer with that MSKU but ShipHero barcode ${args.shipheroBarcode ?? '?'} matches neither UPC ${listing.upc ?? '?'} nor FNSKU ${listing.fnsku ?? '?'} — ${verdict}, not auto-mapping`);
    return null;
  }
  const matchedOn = barcodesMatch(listing.upc, args.shipheroBarcode) === true ? `UPC ${listing.upc}` : `FNSKU ${listing.fnsku}`;
  return recordMapping(args, listing, `listing ${matchedOn} == ShipHero barcode`);
}

async function recordMapping(
  args: { cin7Sku: string; db: SupabaseClient },
  listing: AutoMapping,
  how: string,
): Promise<{ amz_sku: string; amz_asin: string | null; amz_fnsku: string | null }> {
  try {
    await args.db.from('sku_master').insert({
      cin7_sku: args.cin7Sku, amazon_seller_sku: listing.msku, amazon_asin: listing.asin, verified: false,
      notes: `auto-mapped ${new Date().toISOString().slice(0, 10)} by preflight: Amazon offer ${listing.msku}${listing.msku === args.cin7Sku ? ' (== CIN7 SKU)' : ''}; ${how}`,
    });
    console.log(`[auto-map] ${args.cin7Sku} → ${listing.msku} (${listing.asin}): ${how}, recorded in sku_master`);
  } catch (e: any) {
    console.warn(`[auto-map] ${args.cin7Sku}: mapping accepted but sku_master insert failed (will re-resolve next tick): ${e?.message || e}`);
  }
  return { amz_sku: listing.msku, amz_asin: listing.asin, amz_fnsku: listing.fnsku };
}
