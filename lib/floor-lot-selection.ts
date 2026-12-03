/**
 * Floor lot selection — read the lots the warehouse selected for picking on a
 * ShipHero order, so Amazon labels are built on exactly those lots.
 *
 * Why (proposal approved by Weston 2026-12-02, "FBA_Lot_Selection_Proposal"):
 * labels were made ~20 min after a CIN7 transfer was created, on the CIN7
 * comment lot. The floor picked days later and often a different lot (9 of 9
 * mismatches: a later expiry). Amazon will not change a shipment's expiry once
 * labels exist (TR-00846, FBA19XR1V9TY: "Shipment did not contain expected
 * items… expiration 2028-09-30"). Prevention is the only fix.
 *
 * Source: ShipHero writes an order_history entry when an order goes to
 * ready_to_pick. Structured lot fields on the order are empty, so we parse:
 *
 *   Selected locations for picking:<br>SKU CN-SRM-SNAILANTIA-2OZ; Location
 *   A01-02-10-D-03; 735 eaches; Lot Lot 24136A expires at 2027-06-30<br>…
 *
 * Real samples (2026-12-02): TR-00802 (re-selected 52 min later → LATEST wins),
 * TR-00821 (one lot across two locations → summed), TR-00699 (kit SKU).
 *
 * FAIL LOUD: a "Selected locations" entry containing a line we cannot parse
 * makes the whole event `unparsed` — nothing is ever built on a guessed lot.
 */
import { isNonSellableBin } from './shiphero-product-data';

export interface SelectionLine { sku: string; location: string; qty: number; lot: string; expiresAt: string }
export interface SelectionEvent { at: string; user: string | null; lines: SelectionLine[]; unparsed: string[] }

const HEADER = /Selected locations for picking:/i;
// "SKU <sku>; Location <loc>; <n> eaches; Lot Lot <lot> expires at YYYY-MM-DD"
// ShipHero prints the lot as "Lot <name>" after a "Lot " label; tolerate both.
const LINE = /^SKU\s+(.+?);\s*Location\s+(.+?);\s*(\d+)\s+eaches;\s*Lot\s+(?:Lot\s+)?(\S+)\s+expires at\s+(\d{4}-\d{2}-\d{2})\s*$/i;

function clean(s: string): string {
  return String(s || '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim();
}

/** Every selection event in an order's history, oldest first. */
export function parseSelectionHistory(history: Array<{ created_at: string; username?: string | null; information: string }>): SelectionEvent[] {
  const out: SelectionEvent[] = [];
  for (const h of history || []) {
    const info = String(h?.information ?? '');
    if (!HEADER.test(info)) continue;
    const body = info.slice(info.search(HEADER)).replace(HEADER, '');
    const parts = body.split(/<br\s*\/?>|\n/i).map((p) => clean(p.replace(/<[^>]+>/g, ''))).filter(Boolean);
    const ev: SelectionEvent = { at: h.created_at, user: h.username ?? null, lines: [], unparsed: [] };
    for (const p of parts) {
      const m = LINE.exec(p);
      if (!m) { ev.unparsed.push(p); continue; }
      ev.lines.push({ sku: m[1].trim(), location: m[2].trim(), qty: Number(m[3]), lot: m[4].trim(), expiresAt: m[5] });
    }
    if (ev.lines.length === 0 && ev.unparsed.length === 0) ev.unparsed.push('(empty selection entry)');
    out.push(ev);
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

/** The floor's CURRENT choice: the latest selection event (TR-00802 re-selected). */
export function latestSelection(history: Parameters<typeof parseSelectionHistory>[0]): SelectionEvent | null {
  const ev = parseSelectionHistory(history);
  return ev.length ? ev[ev.length - 1] : null;
}

export type SelectionIssueCode =
  | 'NO_SELECTION' | 'UNPARSED' | 'QTY_MISMATCH' | 'UNEXPECTED_SKU'
  | 'EXPIRY_TOO_SHORT' | 'NON_SELLABLE_BIN' | 'PICKABLE_BIN' | 'NOT_FULL_CASES';

export interface SelectionIssue { code: SelectionIssueCode; sku?: string; lot?: string; detail: string }

export const FBA_MIN_DAYS = 105;

/**
 * Validate the latest selection against what the transfer orders.
 * Fail CLOSED: any issue → no labels; the caller holds and asks.
 *   - per SKU, selected total == ordered quantity (never label a guessed gap)
 *   - every lot ≥ 105 days to expiry (FBA_INB_0181)
 *   - never Returns/quarantine/damaged bins, never B-prefix pickable (DTC) bins
 *   - each lot's quantity a whole number of cases (one Amazon box set per lot)
 *
 * Virtual kits (-R1/-R2 revisions, 1:1 wrappers): ShipHero shows the floor's
 * pick as the COMPONENT sku (TR-00539: ordered CN-CAP-LIPOGLUT-90CT-R2, picked
 * CN-CAP-LIPOGLUT-90CT lot 6J18041). Pass `kitComponents[orderedSku]` and the
 * component lines are counted as the kit (qty / perKit, whole kits only).
 * Multi-component virtual kits cannot be lot-mapped safely → refused.
 */
export function validateSelection(
  sel: SelectionEvent | null,
  ordered: Array<{ sku: string; quantity: number }>,
  caseQtyBySku: Record<string, number | null | undefined>,
  today: string = new Date().toISOString().slice(0, 10),
  kitComponents: Record<string, Array<{ sku: string; quantity: number }> | null | undefined> = {},
): { ok: boolean; issues: SelectionIssue[] } {
  const issues: SelectionIssue[] = [];
  if (!sel) return { ok: false, issues: [{ code: 'NO_SELECTION', detail: 'no lots have been selected for picking on the ShipHero order yet' }] };
  if (sel.unparsed.length) {
    return { ok: false, issues: [{ code: 'UNPARSED', detail: `ShipHero selection text not recognised: "${sel.unparsed[0].slice(0, 120)}"` }] };
  }
  const want = new Map<string, number>();
  for (const o of ordered) want.set(o.sku, (want.get(o.sku) ?? 0) + (Number(o.quantity) || 0));
  // component sku → { kit sku, per kit }
  const viaKit = new Map<string, { kit: string; perKit: number }>();
  for (const [kit, comps] of Object.entries(kitComponents)) {
    if (!want.has(kit) || !comps?.length) continue;
    if (comps.length > 1) { issues.push({ code: 'UNEXPECTED_SKU', sku: kit, detail: `${kit} is a kit of ${comps.length} different products — lots cannot be mapped automatically` }); continue; }
    viaKit.set(comps[0].sku, { kit, perKit: Math.max(1, Number(comps[0].quantity) || 1) });
  }
  const got = new Map<string, number>();
  for (const l of sel.lines) {
    const k = !want.has(l.sku) ? viaKit.get(l.sku) : undefined;
    const orderedSku = k ? k.kit : l.sku;
    if (k && l.qty % k.perKit !== 0) issues.push({ code: 'NOT_FULL_CASES', sku: orderedSku, lot: l.lot, detail: `${l.qty} units of ${l.sku} is not a whole number of ${orderedSku} kits (${k.perKit} each)` });
    got.set(orderedSku, (got.get(orderedSku) ?? 0) + (k ? Math.floor(l.qty / k.perKit) : l.qty));
    if (!want.has(orderedSku)) issues.push({ code: 'UNEXPECTED_SKU', sku: l.sku, detail: `${l.sku} is selected but not on the transfer` });
    const days = Math.floor((Date.parse(l.expiresAt) - Date.parse(today)) / 86_400_000);
    if (days < FBA_MIN_DAYS) issues.push({ code: 'EXPIRY_TOO_SHORT', sku: l.sku, lot: l.lot, detail: `lot ${l.lot} expires ${l.expiresAt} (${days} days) — Amazon needs at least ${FBA_MIN_DAYS}` });
    if (isNonSellableBin(l.location)) issues.push({ code: 'NON_SELLABLE_BIN', sku: l.sku, lot: l.lot, detail: `${l.qty} units of lot ${l.lot} selected from ${l.location} (returns/quarantine/damaged bins never ship to FBA)` });
    else if (/^B/i.test(l.location)) issues.push({ code: 'PICKABLE_BIN', sku: l.sku, lot: l.lot, detail: `${l.qty} units of lot ${l.lot} selected from pick bin ${l.location} (FBA ships from bulk only)` });
  }
  for (const [sku, q] of want) {
    const g = got.get(sku) ?? 0;
    if (g !== q) issues.push({ code: 'QTY_MISMATCH', sku, detail: `${sku}: ${g.toLocaleString()} units selected, transfer is ${q.toLocaleString()}` });
  }
  for (const it of toFloorLotItems(sel, kitComponents)) {
    const cq = Number(caseQtyBySku[it.sku]) || 0;
    if (cq > 0 && it.quantity % cq !== 0) issues.push({ code: 'NOT_FULL_CASES', sku: it.sku, lot: it.lot, detail: `lot ${it.lot}: ${it.quantity} units is not a whole number of cases of ${cq}` });
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Selection → auto-submit items (one per ORDERED sku + lot; locations of the
 * same lot summed). Component lines of a 1:1 virtual kit map back to the kit.
 */
export function toFloorLotItems(
  sel: SelectionEvent,
  kitComponents: Record<string, Array<{ sku: string; quantity: number }> | null | undefined> = {},
): Array<{ sku: string; quantity: number; lot: string; expiresAt: string }> {
  const viaKit = new Map<string, { kit: string; perKit: number }>();
  for (const [kit, comps] of Object.entries(kitComponents)) if (comps?.length === 1) viaKit.set(comps[0].sku, { kit, perKit: Math.max(1, Number(comps[0].quantity) || 1) });
  const by = new Map<string, { sku: string; quantity: number; lot: string; expiresAt: string }>();
  for (const l of sel.lines) {
    const k = viaKit.get(l.sku);
    const sku = k ? k.kit : l.sku;
    const qty = k ? Math.floor(l.qty / k.perKit) : l.qty;
    const key = `${sku}\u0000${l.lot}`;
    const cur = by.get(key);
    if (cur) cur.quantity += qty; else by.set(key, { sku, quantity: qty, lot: l.lot, expiresAt: l.expiresAt });
  }
  return Array.from(by.values());
}

/** Stable key of a selection — one notice per distinct selection, never repeated. */
export function selectionKey(sel: SelectionEvent | null): string {
  if (!sel) return 'none';
  return `${sel.at}|` + toFloorLotItems(sel).map((i) => `${i.sku}:${i.lot}:${i.quantity}`).sort().join(',');
}

// ── Comparison with labels already made (interim ready-to-pick alert) ────────

export interface LabelLot { sku: string; lot: string; expiresAt: string; units: number }

/**
 * Does the floor's selection fit the labels? Amazon keys box contents on
 * (sku, expiry), not lot name — a different lot with the SAME expiry is fine.
 * Mismatch = any selected (sku, expiry) quantity above what is labelled.
 */
export function compareSelectionToLabels(sel: SelectionEvent, labels: LabelLot[]): { match: boolean | null; extra: Array<{ sku: string; expiresAt: string; selected: number; labelled: number }> } {
  const lab = new Map<string, number>();
  for (const l of labels) { const k = `${l.sku}|${l.expiresAt}`; lab.set(k, (lab.get(k) ?? 0) + l.units); }
  // A 1:1 virtual kit (-R1) is picked as its component SKU (TR-00539). When the
  // transfer has exactly ONE labelled SKU, a selected SKU that is not labelled
  // maps onto it; with several labelled SKUs we cannot tell → unknown (null),
  // never a false alarm to the floor.
  const labSkus = Array.from(new Set(labels.map((l) => l.sku)));
  const pick = new Map<string, number>();
  for (const l of sel.lines) {
    let sku = l.sku;
    if (!labSkus.includes(sku)) { if (labSkus.length === 1) sku = labSkus[0]; else return { match: null, extra: [] }; }
    const k = `${sku}|${l.expiresAt}`; pick.set(k, (pick.get(k) ?? 0) + l.qty);
  }
  const extra: Array<{ sku: string; expiresAt: string; selected: number; labelled: number }> = [];
  for (const [k, q] of pick) {
    const have = lab.get(k) ?? 0;
    if (q > have) { const [sku, expiresAt] = k.split('|'); extra.push({ sku, expiresAt, selected: q, labelled: have }); }
  }
  return { match: extra.length === 0, extra };
}

// ── Shared floor text (used by the kit work order and the CONFIRM LOTS one) ──

/** The CONFIRM LOTS step, appended to a work order's instructions. */
export function buildConfirmLotsStep(orderLabel: string): string {
  return (
    `CONFIRM LOTS (required before Amazon labels are made):\n` +
    `1. Move order ${orderLabel} to Ready to Pick and select the lots and locations you will ship. Bulk (A-) locations only; never Returns or pick (B-) bins.\n` +
    `2. Select the full transfer quantity, in whole cases.\n` +
    `3. Mark this work order Complete. Amazon labels are then made for exactly the lots selected and post to the FBA channel.\n` +
    `If you change the lots after completing, the labels will not match — reply in the FBA channel instead.`
  );
}

// ── ShipHero read ────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Order status + history. Backs off on code:30; throws on anything else. */
export async function fetchOrderSelection(token: string, orderId: string): Promise<{ orderNumber: string; fulfillmentStatus: string; wholesaleStatus: string | null; history: Array<{ created_at: string; username: string | null; information: string }> }> {
  const query = `{ order(id: "${orderId}") { data { order_number fulfillment_status wholesale_order { status } order_history { created_at username information } } } }`;
  for (let i = 0; i < 6; i++) {
    const r = await fetch('https://public-api.shiphero.com/graphql', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
    const j: any = await r.json().catch(() => null);
    const errs = JSON.stringify(j?.errors ?? '');
    if (/"code":\s*30|not enough credits/i.test(errs)) { const m = errs.match(/(\d+) seconds/); await sleep(((m ? Number(m[1]) : 10) + 2) * 1000); continue; }
    if (j?.errors?.length) throw new Error(`ShipHero order history: ${errs.slice(0, 200)}`);
    const d = j?.data?.order?.data;
    if (!d) throw new Error(`ShipHero order ${orderId} not readable`);
    return { orderNumber: d.order_number, fulfillmentStatus: String(d.fulfillment_status ?? ''), wholesaleStatus: d.wholesale_order?.status ?? null, history: d.order_history ?? [] };
  }
  throw new Error('ShipHero order history: code:30 credits exhausted after retries');
}

/** Bulk locations holding a lot (for "the label lot is in A01-…"). Fail-open → []. */
export async function lotLocations(token: string, sku: string, lot: string): Promise<Array<{ location: string; qty: number }>> {
  const query = `{ warehouse_products(sku: "${sku}") { data(first: 5) { edges { node { locations(first: 200) { edges { node { quantity location { name pickable } expiration_lot { name } } } } } } } } }`;
  try {
    for (let i = 0; i < 4; i++) {
      const j: any = await fetch('https://public-api.shiphero.com/graphql', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) }).then((r) => r.json());
      if (/"code":\s*30/.test(JSON.stringify(j?.errors ?? ''))) { await sleep(12_000); continue; }
      const out: Array<{ location: string; qty: number }> = [];
      for (const wp of j?.data?.warehouse_products?.data?.edges ?? []) for (const e of wp?.node?.locations?.edges ?? []) {
        const n = e?.node;
        if (n?.expiration_lot?.name === lot && (n.quantity ?? 0) > 0 && n.location?.pickable !== true && !isNonSellableBin(n.location?.name)) out.push({ location: n.location.name, qty: n.quantity });
      }
      return out.sort((a, b) => b.qty - a.qty);
    }
  } catch { /* fail-open */ }
  return [];
}
