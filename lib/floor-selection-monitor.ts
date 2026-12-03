/**
 * Ready-to-pick lot monitor (proposal §6 interim alert + §5 "selection changed
 * after labels" rule). READ-ONLY: never writes ShipHero, CIN7 or Amazon.
 *
 * Every tick it reads the Vegas→FBA wholesale orders ShipHero updated since the
 * last tick (orders(updated_from:…) — cheap: complexity ~101), and for each one
 * whose LATEST floor lot selection is new (selectionKey changed):
 *   - transfer HAS labels  → compare the selection's (sku, expiry) to the
 *     labelled (sku, expiry). Amazon keys box contents on expiry, so a
 *     different lot with the same expiry is fine. Mismatch → ONE floor post
 *     naming the label lot + where it is and the lot the floor picked.
 *   - transfer has NO labels → nothing here (the CONFIRM LOTS flow owns it).
 *
 * One message per distinct selection: the last-seen key is stored at
 * request_payload.floor_selection (jsonb merge; work_order / alerted_at and
 * every other key kept byte-for-byte). Re-selecting the same lots is silent.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  latestSelection, selectionKey, compareSelectionToLabels, fetchOrderSelection, lotLocations,
  type SelectionEvent, type LabelLot,
} from './floor-lot-selection';

export interface MonitorRow {
  id: string;
  cin7_transfer_number: string;
  shiphero_order_id: string | null;
  shiphero_order_number: string | null;
  request_payload: any;
}

export interface MonitorDeps {
  /** Orders ShipHero updated since `sinceIso` (id + order_number). */
  changedOrders: (sinceIso: string) => Promise<Array<{ id: string; order_number: string }>>;
  /** Bridge rows for those ShipHero order ids. */
  rowsForOrders: (orderIds: string[]) => Promise<MonitorRow[]>;
  readOrder: (orderId: string) => Promise<{ history: any[]; fulfillmentStatus: string; wholesaleStatus: string | null }>;
  /** Active labels for the transfer, per (sku, lot, expiry, units). */
  labelsFor: (transfer: string) => Promise<LabelLot[]>;
  lotWhere: (sku: string, lot: string) => Promise<Array<{ location: string; qty: number }>>;
  /** Merge {floor_selection} into request_payload (keep every other key). */
  saveSelection: (row: MonitorRow, state: FloorSelectionState) => Promise<void>;
  post: (html: string) => Promise<boolean>;
  now?: () => Date;
}

export interface FloorSelectionState {
  key: string;
  at: string;
  user: string | null;
  items: Array<{ sku: string; lot: string; quantity: number; expiresAt: string }>;
  checked_at: string;
  label_match?: boolean | null;
  alerted_at?: string | null;
}

export interface MonitorResult {
  ordersChanged: number;
  rowsChecked: number;
  newSelections: string[];
  mismatchesAlerted: string[];
  matched: string[];
  unlabelled: string[];
  unparsed: string[];
  errors: string[];
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function buildMismatchNotice(args: {
  orderNumber: string; transfer: string; sel: SelectionEvent; labels: LabelLot[];
  extra: Array<{ sku: string; expiresAt: string; selected: number; labelled: number }>;
  where: Record<string, Array<{ location: string; qty: number }>>;
}): string {
  const L: string[] = [];
  L.push(`⚠️ <b>${esc(args.orderNumber)}</b> (${esc(args.transfer)}): the lot selected for picking does not match the Amazon labels.`);
  L.push('');
  L.push('<b>Labels are for:</b>');
  const byLot = new Map<string, LabelLot>();
  for (const l of args.labels) { const k = `${l.sku}|${l.lot}`; const c = byLot.get(k); if (c) c.units += l.units; else byLot.set(k, { ...l }); }
  for (const l of byLot.values()) {
    const w = (args.where[`${l.sku}|${l.lot}`] || []).slice(0, 3).map((x) => `${esc(x.location)} (${x.qty})`).join(', ');
    L.push(`• Lot <code>${esc(l.lot)}</code>, exp ${esc(l.expiresAt)}: ${l.units.toLocaleString()} units${w ? `, in ${w}` : ''}`);
  }
  L.push('');
  L.push(`<b>Selected for picking</b>${args.sel.user ? ` (${esc(args.sel.user)})` : ''}:`);
  for (const l of args.sel.lines) L.push(`• Lot <code>${esc(l.lot)}</code>, exp ${esc(l.expiresAt)}: ${l.qty.toLocaleString()} units from ${esc(l.location)}`);
  L.push('');
  L.push('Amazon will not accept a different expiry on these labels. <b>Please re-select the label lot before boxing.</b> If that lot is not available, reply here and do not ship.');
  return L.join('\n');
}

export async function monitorFloorSelections(deps: MonitorDeps, sinceIso: string, opts: { seed?: boolean } = {}): Promise<MonitorResult> {
  const now = (deps.now ?? (() => new Date()))();
  const res: MonitorResult = { ordersChanged: 0, rowsChecked: 0, newSelections: [], mismatchesAlerted: [], matched: [], unlabelled: [], unparsed: [], errors: [] };
  const orders = await deps.changedOrders(sinceIso);
  res.ordersChanged = orders.length;
  if (!orders.length) return res;
  const rows = await deps.rowsForOrders(orders.map((o) => o.id));
  for (const row of rows) {
    const tr = row.cin7_transfer_number;
    if (!row.shiphero_order_id) continue;
    res.rowsChecked++;
    try {
      const o = await deps.readOrder(row.shiphero_order_id);
      if (/fulfilled|cancel/i.test(o.fulfillmentStatus) || /fulfilled|cancel/i.test(String(o.wholesaleStatus))) continue;
      const sel = latestSelection(o.history);
      if (!sel) continue;
      const key = selectionKey(sel);
      const prev: FloorSelectionState | undefined = row.request_payload?.floor_selection;
      if (prev?.key === key) continue; // already handled this exact selection
      res.newSelections.push(tr);
      const state: FloorSelectionState = {
        key, at: sel.at, user: sel.user, checked_at: now.toISOString(),
        items: sel.lines.length ? Object.values(sel.lines.reduce((m: any, l) => { const k = `${l.sku}|${l.lot}`; (m[k] ||= { sku: l.sku, lot: l.lot, quantity: 0, expiresAt: l.expiresAt }).quantity += l.qty; return m; }, {})) as any : [],
      };
      if (sel.unparsed.length) {
        res.unparsed.push(tr);
        state.label_match = null;
        await deps.saveSelection(row, state);
        continue;
      }
      const labels = await deps.labelsFor(tr);
      if (!labels.length) { res.unlabelled.push(tr); state.label_match = null; await deps.saveSelection(row, state); continue; }
      const cmp = compareSelectionToLabels(sel, labels);
      state.label_match = cmp.match;
      if (cmp.match === null) { res.unparsed.push(tr); await deps.saveSelection(row, state); continue; }
      if (cmp.match) { res.matched.push(tr); await deps.saveSelection(row, state); continue; }
      // Seed mode (first deploy): record what is already on the floor without
      // posting — those transfers are on the 2026-12-02 fix list already.
      if (opts.seed) { res.mismatchesAlerted.push(`${tr} (seeded, not posted)`); state.alerted_at = null; await deps.saveSelection(row, state); continue; }
      const where: Record<string, Array<{ location: string; qty: number }>> = {};
      for (const l of labels) { const k = `${l.sku}|${l.lot}`; if (!where[k]) where[k] = await deps.lotWhere(l.sku, l.lot).catch(() => []); }
      const ok = await deps.post(buildMismatchNotice({ orderNumber: row.shiphero_order_number || tr, transfer: tr, sel, labels, extra: cmp.extra, where }));
      state.alerted_at = ok ? now.toISOString() : null;
      await deps.saveSelection(row, state);
      if (ok) res.mismatchesAlerted.push(tr); else res.errors.push(`${tr}: mismatch notice not delivered`);
    } catch (e: any) {
      res.errors.push(`${tr}: ${String(e?.message || e).slice(0, 200)}`);
    }
  }
  return res;
}

// ── Production wiring ────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function productionMonitorDeps(db: SupabaseClient, token: string, post: (html: string) => Promise<boolean>): MonitorDeps {
  return {
    changedOrders: async (since) => {
      const out: Array<{ id: string; order_number: string }> = [];
      let after: string | null = null;
      for (let page = 0; page < 10; page++) {
        const q = `{ orders(fulfillment_status: "Wholesale", updated_from: "${since}") { data(first: 100${after ? `, after: "${after}"` : ''}) { pageInfo { hasNextPage endCursor } edges { node { id order_number } } } } }`;
        let j: any = null;
        for (let i = 0; i < 5; i++) {
          j = await fetch('https://public-api.shiphero.com/graphql', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q }) }).then((r) => r.json()).catch(() => null);
          if (/"code":\s*30/.test(JSON.stringify(j?.errors ?? ''))) { await sleep(12_000); continue; }
          break;
        }
        if (j?.errors?.length) throw new Error(`ShipHero changed orders: ${JSON.stringify(j.errors).slice(0, 200)}`);
        const d = j?.data?.orders?.data;
        for (const e of d?.edges ?? []) if (/^AMZ_|^REF_|^CIN7-TR-/i.test(e.node.order_number)) out.push(e.node);
        if (!d?.pageInfo?.hasNextPage) break;
        after = d.pageInfo.endCursor;
      }
      return out;
    },
    rowsForOrders: async (ids) => {
      if (!ids.length) return [];
      const { data, error } = await db.from('cin7_transfer_shiphero_orders')
        .select('id, cin7_transfer_number, shiphero_order_id, shiphero_order_number, request_payload')
        .in('shiphero_order_id', ids).eq('status', 'synced');
      if (error) throw new Error(`monitor rows: ${error.message}`);
      return (data ?? []) as MonitorRow[];
    },
    readOrder: (id) => fetchOrderSelection(token, id),
    labelsFor: async (tr) => {
      const { data, error } = await db.from('fba_shipments')
        .select('cin7_sku, cin7_lot, lot_expiration, status, prep_instructions')
        .or(`cin7_transfer_number.eq.CIN7-${tr},cin7_transfer_number.eq.${tr},cin7_transfer_number.like.CIN7-${tr}-S*`)
        .not('status', 'in', '(cancelled,voided,failed)');
      if (error) throw new Error(`monitor labels: ${error.message}`);
      return (data ?? []).filter((r: any) => r.cin7_lot && r.lot_expiration).map((r: any) => ({
        sku: r.cin7_sku, lot: r.cin7_lot, expiresAt: String(r.lot_expiration).slice(0, 10),
        // Older rows lack label_set.units → compare on expiry only (never a
        // false "too many units" alert to the floor from missing bookkeeping).
        units: Number(r.prep_instructions?.label_set?.units) || Number.MAX_SAFE_INTEGER,
      }));
    },
    lotWhere: (sku, lot) => lotLocations(token, sku, lot),
    saveSelection: async (row, state) => {
      // Re-read and merge so a concurrent work_order / alerted_at write is kept.
      const { data } = await db.from('cin7_transfer_shiphero_orders').select('request_payload').eq('id', row.id).maybeSingle();
      const rp = (data as any)?.request_payload ?? row.request_payload ?? {};
      const { error } = await db.from('cin7_transfer_shiphero_orders').update({ request_payload: { ...rp, floor_selection: state } }).eq('id', row.id);
      if (error) throw new Error(`monitor save: ${error.message}`);
    },
    post,
  };
}
