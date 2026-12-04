/**
 * CONFIRM LOTS — the floor's lot selection becomes the Amazon label lot.
 * (Proposal "FBA_Lot_Selection_Proposal_for_Weston_2026-12-02", §5, approved.)
 *
 * Flow, for a NEW Vegas→FBA transfer when the flag is on:
 *   1. sync creates the ShipHero order, then (instead of queueing the Amazon
 *      handoff) creates ONE CUSTOM "CONFIRM LOTS" work order and parks the row
 *      behind it — same request_payload.work_order mechanism as kit/data-fix
 *      work orders, so the existing poller releases it and the existing
 *      reconciler refuses to fire until it is COMPLETED. Kit transfers: the
 *      kit work order's instructions carry the CONFIRM LOTS step (one WO).
 *   2. floor moves the order to ready_to_pick, selects lots/locations, marks
 *      the work order Complete.
 *   3. reconciler (at the fire decision) reads the LATEST selection, validates
 *      it (lib/floor-lot-selection.validateSelection) and fires auto-submit
 *      with exactly those (sku, lot, qty) items. Invalid / missing → hold +
 *      ONE floor message saying what to fix; never FEFO, never a guess.
 *   4. close-out already completes CIN7 with ShipHero's shipped lots.
 *
 * Switch: env FBA_FLOOR_LOT_SELECTION
 *   'all'  (DEFAULT since 2026-12-05, Weston: "this should have been set up for
 *          all transfers not just kits") — every new Vegas→FBA transfer.
 *   'kits' — only transfers that wait on a kit WO (the 12/03 pilot scope).
 *   'off'  — kill switch: nothing changes anywhere.
 *   'all'  — every new Vegas→FBA transfer.
 *   Optional allow-list env FBA_FLOOR_LOT_SELECTION_TRANSFERS="TR-01070,…" for
 *   the single-transfer canary (applies on top of 'off').
 *
 * A row is in the new flow iff request_payload.lot_selection_mode === 'floor'.
 * That marker is written at sync time, so flipping the flag never changes how
 * an already-labelled or already-parked transfer behaves.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createCustomWorkOrder } from './shiphero-work-orders';
import { parkRow, SHIPHERO_LV_WAREHOUSE_GRAPH_ID, SHIPHERO_CUSTOMER_ACCOUNT_ID, type WorkOrderState } from './kit-work-order-gate';
import { latestSelection, validateSelection, toFloorLotItems, selectionKey, buildConfirmLotsStep, type SelectionIssue } from './floor-lot-selection';
export { buildConfirmLotsStep };

export type FloorLotMode = 'off' | 'kits' | 'all';

export function floorLotMode(env: Record<string, string | undefined> = process.env): FloorLotMode {
  // Default 'all' (Weston 2026-12-05). 12/03-12/05 the default was 'kits' and
  // non-kit transfers (TR-01078..01085) silently kept getting CIN7-comment
  // labels. Kill switch: FBA_FLOOR_LOT_SELECTION=off in Vercel (no deploy).
  // Unrecognised values stay 'all' — a typo must not quietly narrow scope.
  const v = String(env.FBA_FLOOR_LOT_SELECTION ?? 'all').trim().toLowerCase();
  return v === 'off' ? 'off' : v === 'kits' ? 'kits' : 'all';
}

export function canaryTransfers(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set(String(env.FBA_FLOOR_LOT_SELECTION_TRANSFERS ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
}

/** Should THIS newly-synced transfer use the floor-selection flow? */
export function useFloorSelection(transferNumber: string, isKitTransfer: boolean, env: Record<string, string | undefined> = process.env): boolean {
  const tr = String(transferNumber).replace(/^CIN7-/, '').toUpperCase();
  if (canaryTransfers(env).has(tr)) return true;
  const mode = floorLotMode(env);
  return mode === 'all' || (mode === 'kits' && isKitTransfer);
}

export function isFloorSelectionRow(requestPayload: any): boolean {
  return requestPayload?.lot_selection_mode === 'floor';
}

// ── Work order text (floor-facing: short, formal, no engineering) ─────────────

export function buildConfirmLotsWorkOrderText(args: { transferNumber: string; orderNumber?: string | null; lines: Array<{ sku: string; quantity: number }>; suggestion?: string | null }) {
  const label = (args.orderNumber || '').trim() || args.transferNumber;
  const what = args.lines.map((l) => `${l.quantity.toLocaleString()} × ${l.sku}`).join(', ');
  return {
    name: `${label} · CONFIRM LOTS`,
    instructions:
      `Order ${label} (CIN7 ${args.transferNumber}) → Amazon FBA: ${what}.\n` +
      buildConfirmLotsStep(label) +
      (args.suggestion ? `\nOldest eligible stock (suggestion, first-expiry-first-out): ${args.suggestion}` : ''),
  };
}

export function buildConfirmLotsNotice(state: WorkOrderState, transferNumber: string, lines: Array<{ sku: string; quantity: number }>, suggestion?: string | null): string {
  const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const order = state.order_number ? esc(state.order_number) : esc(transferNumber);
  const L: string[] = [];
  L.push(`🔧 <b>Work Order — Confirm Lots Before FBA Labels</b>`);
  L.push('');
  L.push(`<b>Order:</b> ${order} (${esc(transferNumber)})`);
  for (const l of lines) L.push(`<b>Product:</b> <code>${esc(l.sku)}</code> · ${l.quantity.toLocaleString()} units`);
  L.push(`<b>Work Order:</b> <code>${esc(state.ids.join(', '))}</code> (Custom) · HIGH`);
  L.push('');
  L.push('<b>What to do:</b>');
  L.push(`1. Move the order to <b>Ready to Pick</b> and select the lots and locations you will ship (bulk A- locations only).`);
  L.push(`2. Select the <b>full quantity</b>, in whole cases.`);
  L.push(`3. Mark work order <code>${esc(state.ids.join(', '))}</code> <b>Complete</b>.`);
  if (suggestion) { L.push(''); L.push(`<b>Oldest eligible stock:</b> ${esc(suggestion)}`); }
  L.push('');
  L.push('Amazon labels are made for exactly the lots selected and post here automatically, usually within 30 minutes of completion.');
  return L.join('\n');
}

/**
 * Sync-time: create the CONFIRM LOTS work order and park the row. Writes the
 * lot_selection_mode marker in the SAME update (parkRow merges request_payload).
 */
export async function parkForLotConfirmation(
  deps: { supabase: SupabaseClient; shipheroToken: string; createWorkOrder?: typeof createCustomWorkOrder; sendTelegram?: (html: string) => Promise<boolean>; suggestion?: (sku: string) => Promise<string | null>; now?: () => Date },
  transfer: { id: string; transferNumber: string; destinationName?: string | null; lines: Array<{ sku: string; quantity: number }>; shipheroOrderNumber?: string | null },
): Promise<WorkOrderState> {
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();
  const primary = transfer.lines[0];
  let suggestion: string | null = null;
  if (deps.suggestion) { try { suggestion = await deps.suggestion(primary.sku); } catch { suggestion = null; } }
  const text = buildConfirmLotsWorkOrderText({ transferNumber: transfer.transferNumber, orderNumber: transfer.shipheroOrderNumber, lines: transfer.lines, suggestion });
  const wo = await (deps.createWorkOrder ?? createCustomWorkOrder)(deps.shipheroToken, {
    warehouseId: SHIPHERO_LV_WAREHOUSE_GRAPH_ID, customerAccountId: SHIPHERO_CUSTOMER_ACCOUNT_ID,
    sku: primary.sku, quantity: primary.quantity, name: text.name, instructions: text.instructions,
    requestedDate: nowIso.slice(0, 10) + 'T00:00:00', priority: 'HIGH',
  });
  const state: WorkOrderState = {
    type: 'CUSTOM', ids: [String(wo.legacyId)], status: 'IN_PROGRESS', created_at: nowIso, completed_at: null, last_nudge_at: null,
    kit_sku: primary.sku, kit_qty: primary.quantity, order_number: transfer.shipheroOrderNumber ?? null,
    pack_count: null, amazon_msku: null, reason: 'confirm_lots',
  };
  await parkRow(deps.supabase, transfer.id, transfer.destinationName || '', state);
  await markFloorSelectionRow(deps.supabase, transfer.id, transfer.destinationName || '');
  if (deps.sendTelegram) {
    try { await deps.sendTelegram(buildConfirmLotsNotice(state, transfer.transferNumber, transfer.lines, suggestion)); }
    catch (e: any) { console.warn(`[confirm-lots] ${transfer.transferNumber}: notice failed (non-fatal): ${e?.message || e}`); }
  }
  return state;
}

/** Write lot_selection_mode='floor' (merge; every other key kept). */
export async function markFloorSelectionRow(supabase: SupabaseClient, cin7TransferId: string, cin7Destination: string): Promise<void> {
  const { data: row, error } = await supabase.from('cin7_transfer_shiphero_orders').select('id, request_payload')
    .eq('cin7_transfer_id', cin7TransferId).eq('cin7_destination', cin7Destination).maybeSingle();
  if (error || !row) throw new Error(`confirm-lots: bridge row not found for ${cin7TransferId}: ${error?.message ?? 'none'}`);
  const { error: e2 } = await supabase.from('cin7_transfer_shiphero_orders')
    .update({ request_payload: { ...(row.request_payload || {}), lot_selection_mode: 'floor' } }).eq('id', row.id);
  if (e2) throw new Error(`confirm-lots: mark failed: ${e2.message}`);
}

// ── Fire-time decision (reconciler) ──────────────────────────────────────────

export type FloorFireDecision =
  | { action: 'fire'; items: Array<{ sku: string; quantity: number; lot: string }>; key: string; detail: string }
  | { action: 'hold'; issues: SelectionIssue[]; key: string; detail: string }
  | { action: 'unknown'; detail: string };

/**
 * Pure-ish: given the order history + ordered lines + case quantities, decide.
 * `readHistory` throwing → unknown (re-check next tick; nothing posted).
 */
export async function decideFloorFire(args: {
  orderedLines: Array<{ sku: string; quantity: number }>;
  readHistory: () => Promise<any[]>;
  caseQty: (sku: string) => Promise<number | null>;
  kitComponents?: (sku: string) => Promise<Array<{ sku: string; quantity: number }> | null>;
  today?: string;
}): Promise<FloorFireDecision> {
  let history: any[];
  try { history = await args.readHistory(); }
  catch (e: any) { return { action: 'unknown', detail: `ShipHero order history unreadable: ${String(e?.message || e).slice(0, 160)}` }; }
  const sel = latestSelection(history);
  const caseQtyBySku: Record<string, number | null> = {};
  const kits: Record<string, Array<{ sku: string; quantity: number }> | null> = {};
  for (const l of args.orderedLines) {
    try { caseQtyBySku[l.sku] = await args.caseQty(l.sku); } catch { return { action: 'unknown', detail: `case quantity unreadable for ${l.sku}` }; }
    if (args.kitComponents) { try { kits[l.sku] = await args.kitComponents(l.sku); } catch { return { action: 'unknown', detail: `kit components unreadable for ${l.sku}` }; } }
  }
  const key = selectionKey(sel);
  const v = validateSelection(sel, args.orderedLines, caseQtyBySku, args.today, kits);
  if (!v.ok) return { action: 'hold', issues: v.issues, key, detail: v.issues.map((i) => i.detail).join('; ') };
  const items = toFloorLotItems(sel!, kits).map((i) => ({ sku: i.sku, quantity: i.quantity, lot: i.lot }));
  return { action: 'fire', items, key, detail: `floor selection ${sel!.at} by ${sel!.user ?? '?'}: ${items.map((i) => `${i.sku}/${i.lot}=${i.quantity}`).join(', ')}` };
}

export function buildSelectionHoldNotice(args: { orderNumber: string; transfer: string; issues: SelectionIssue[]; workOrderIds?: string[] }): string {
  const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const L: string[] = [];
  L.push(`⏸ <b>${esc(args.orderNumber)}</b> (${esc(args.transfer)}): Amazon labels <b>not</b> made yet. The lot selection needs a correction:`);
  args.issues.slice(0, 6).forEach((i, n) => L.push(`${n + 1}. ${esc(i.detail)}`));
  L.push('');
  L.push('Please correct the selection on the ShipHero order (Ready to Pick → select lots). Labels are made automatically once the selection is complete and correct. Do not box this transfer yet.');
  return L.join('\n');
}
