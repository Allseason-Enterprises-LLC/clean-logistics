/**
 * CONFIRM LOTS — flag, park, fire-time decision, wiring.
 * Run: npx tsx scripts/_test-floor-lot-confirm.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  floorLotMode, useFloorSelection, isFloorSelectionRow, decideFloorFire, parkForLotConfirmation,
  buildConfirmLotsNotice, buildConfirmLotsWorkOrderText, buildSelectionHoldNotice,
} from '../lib/floor-lot-confirm';
import { buildWorkOrderCreatedNotice } from '../lib/kit-work-order-gate';

let fails = 0;
const ok = (l: string, c: boolean, x = '') => { if (!c) fails++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };

const H821 = [{ created_at: '2026-11-19T18:26:52', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-CAP-GARLICOREG-120BG; Location A01-03-06-E-03; 1260 eaches; Lot Lot 0426352 expires at 2028-05-31<br>SKU CN-CAP-GARLICOREG-120BG; Location A01-03-06-E-02; 980 eaches; Lot Lot 0426352 expires at 2028-05-31' }];
const H539 = [{ created_at: '2026-10-08T20:00:00', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-CAP-LIPOGLUT-90CT; Location A01-05-12-B-01; 1890 eaches; Lot Lot 6J18041 expires at 2028-09-30' }];

(async () => {
  // ── flag ──
  ok('🔴 default (unset) → ALL transfers (Weston 2026-12-05: "should have been set up for all transfers not just kits")', floorLotMode({}) === 'all');
  ok('garbage → all (a typo must not quietly narrow scope)', floorLotMode({ FBA_FLOOR_LOT_SELECTION: 'yes please' }) === 'all');
  ok('off is the kill switch', floorLotMode({ FBA_FLOOR_LOT_SELECTION: 'OFF' }) === 'off');
  ok('kits / all parsed', floorLotMode({ FBA_FLOOR_LOT_SELECTION: 'KITS' }) === 'kits' && floorLotMode({ FBA_FLOOR_LOT_SELECTION: ' all ' }) === 'all');
  ok('🔴 off → nobody uses the new flow (kit or not)', !useFloorSelection('TR-01070', true, { FBA_FLOOR_LOT_SELECTION: 'off' }) && !useFloorSelection('TR-01070', false, { FBA_FLOOR_LOT_SELECTION: 'off' }));
  ok('🔴 default → NON-KIT transfers use the floor flow too (TR-01078..01085 regression)', useFloorSelection('TR-01078', false, {}) && useFloorSelection('TR-01070', true, {}));
  ok('kits → only kit transfers', useFloorSelection('TR-01070', true, { FBA_FLOOR_LOT_SELECTION: 'kits' }) && !useFloorSelection('TR-01070', false, { FBA_FLOOR_LOT_SELECTION: 'kits' }));
  ok('all → everyone', useFloorSelection('TR-01070', false, { FBA_FLOOR_LOT_SELECTION: 'all' }));
  ok('canary list works with the flag off (CIN7- prefix tolerated)', useFloorSelection('CIN7-TR-01070', false, { FBA_FLOOR_LOT_SELECTION: 'off', FBA_FLOOR_LOT_SELECTION_TRANSFERS: 'tr-01070, TR-01071' }) && !useFloorSelection('TR-01072', false, { FBA_FLOOR_LOT_SELECTION: 'off', FBA_FLOOR_LOT_SELECTION_TRANSFERS: 'TR-01070' }));
  ok('row marker', isFloorSelectionRow({ lot_selection_mode: 'floor' }) && !isFloorSelectionRow({}) && !isFloorSelectionRow(null));

  // ── fire decision ──
  {
    const d = await decideFloorFire({ orderedLines: [{ sku: 'CN-CAP-GARLICOREG-120BG', quantity: 2240 }], readHistory: async () => H821, caseQty: async () => 70, today: '2026-12-02' });
    ok('🔴 valid selection → fire with EXACTLY the floor lot', d.action === 'fire' && JSON.stringify((d as any).items) === JSON.stringify([{ sku: 'CN-CAP-GARLICOREG-120BG', quantity: 2240, lot: '0426352' }]), JSON.stringify(d));
  }
  {
    const d = await decideFloorFire({ orderedLines: [{ sku: 'CN-CAP-GARLICOREG-120BG', quantity: 2400 }], readHistory: async () => H821, caseQty: async () => 70, today: '2026-12-02' });
    ok('🔴 short selection → hold, never fire', d.action === 'hold' && (d as any).issues.some((i: any) => i.code === 'QTY_MISMATCH'));
  }
  {
    const d = await decideFloorFire({ orderedLines: [{ sku: 'X', quantity: 10 }], readHistory: async () => [], caseQty: async () => 10 });
    ok('no selection yet → hold NO_SELECTION', d.action === 'hold' && (d as any).issues[0].code === 'NO_SELECTION');
  }
  {
    const d = await decideFloorFire({ orderedLines: [{ sku: 'X', quantity: 10 }], readHistory: async () => { throw new Error('code:30'); }, caseQty: async () => 10 });
    ok('ShipHero unreadable → unknown (skip tick, no post, no fire)', d.action === 'unknown');
  }
  {
    const d = await decideFloorFire({ orderedLines: [{ sku: 'X', quantity: 10 }], readHistory: async () => H821, caseQty: async () => { throw new Error('boom'); } });
    ok('case qty unreadable → unknown', d.action === 'unknown');
  }
  {
    // -R2 virtual kit: floor picks the component (TR-00539 real history)
    const d = await decideFloorFire({
      orderedLines: [{ sku: 'CN-CAP-LIPOGLUT-90CT-R2', quantity: 1890 }], readHistory: async () => H539, caseQty: async () => 126,
      kitComponents: async (s) => (s === 'CN-CAP-LIPOGLUT-90CT-R2' ? [{ sku: 'CN-CAP-LIPOGLUT-90CT', quantity: 1 }] : null), today: '2026-12-02',
    });
    ok('🔴 -R2 virtual kit: component pick maps back to the kit SKU + floor lot', d.action === 'fire' && (d as any).items[0].sku === 'CN-CAP-LIPOGLUT-90CT-R2' && (d as any).items[0].lot === '6J18041' && (d as any).items[0].quantity === 1890, JSON.stringify(d));
  }
  {
    const d = await decideFloorFire({
      orderedLines: [{ sku: 'KIT-3', quantity: 10 }], readHistory: async () => H539, caseQty: async () => 10,
      kitComponents: async () => [{ sku: 'A', quantity: 1 }, { sku: 'B', quantity: 2 }], today: '2026-12-02',
    });
    ok('multi-component virtual kit → hold (cannot map lots safely)', d.action === 'hold');
  }

  // ── park at sync ──
  {
    const updates: any[] = []; const created: any[] = []; const posts: string[] = [];
    const row: { id: string; request_payload: any } = { id: 'b1', request_payload: { partnerLineItems: [{ sku: 'CN-A', quantity: 70 }], keep: 'me' } };
    const sb: any = {
      from: () => ({
        select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }) }),
        update: (u: any) => { updates.push(u); row.request_payload = u.request_payload ?? row.request_payload; return { eq: async () => ({ error: null }) }; },
      }),
    };
    const st = await parkForLotConfirmation(
      { supabase: sb, shipheroToken: 't', createWorkOrder: async (_t, input) => { created.push(input); return { id: 'g', legacyId: 999001, status: 'IN_PROGRESS', type: 'CUSTOM' }; }, sendTelegram: async (h) => { posts.push(h); return true; }, now: () => new Date('2026-12-02T20:00:00Z') },
      { id: 'cin7id', transferNumber: 'TR-01070', destinationName: 'Amazon FBA', lines: [{ sku: 'CN-A', quantity: 70 }], shipheroOrderNumber: 'AMZ_A_01070' },
    );
    ok('creates ONE CUSTOM work order named "… · CONFIRM LOTS"', created.length === 1 && /CONFIRM LOTS/.test(created[0].name) && created[0].priority === 'HIGH');
    ok('…instructions tell the floor: Ready to Pick, select lots, full qty, Complete', /Ready to Pick/.test(created[0].instructions) && /full transfer quantity/.test(created[0].instructions) && /Complete/.test(created[0].instructions));
    ok('row parked (work_order) AND marked lot_selection_mode=floor; other keys kept', row.request_payload.work_order?.ids?.[0] === '999001' && row.request_payload.lot_selection_mode === 'floor' && row.request_payload.keep === 'me' && !!row.request_payload.partnerLineItems);
    ok('work order state reason = confirm_lots', st.reason === 'confirm_lots');
    ok('ONE floor notice, no engineering words', posts.length === 1 && /Confirm Lots/.test(posts[0]) && !/reconciler|preflight|supabase|cron|FEFO/i.test(posts[0]));
  }

  // ── text ──
  {
    const t = buildConfirmLotsWorkOrderText({ transferNumber: 'TR-1', orderNumber: 'AMZ_X_1', lines: [{ sku: 'CN-X', quantity: 700 }], suggestion: 'lot 2601 exp 2028-01-31 in A01-01' });
    ok('WO text carries the FEFO suggestion when given', /Oldest eligible stock/.test(t.instructions) && /2601/.test(t.instructions));
    const h = buildSelectionHoldNotice({ orderNumber: 'AMZ_X_1', transfer: 'TR-1', issues: [{ code: 'QTY_MISMATCH', detail: 'CN-X: 630 units selected, transfer is 700' }] });
    ok('hold notice: names the problem, says do not box', /630 units selected/.test(h) && /Do not box/.test(h) && !/reconciler|preflight/i.test(h));
    const kitNotice = buildWorkOrderCreatedNotice({ type: 'ASSEMBLY', ids: ['1'], status: 'IN_PROGRESS', created_at: 'x', kit_sku: 'K', kit_qty: 10, reason: 'r', confirm_lots: true } as any, 'TR-1');
    ok('kit WO notice with confirm_lots: adds the select-lots step before Complete', /Ready to Pick/.test(kitNotice) && /6\. Mark work order/.test(kitNotice));
    const kitPlain = buildWorkOrderCreatedNotice({ type: 'ASSEMBLY', ids: ['1'], status: 'IN_PROGRESS', created_at: 'x', kit_sku: 'K', kit_qty: 10, reason: 'r' } as any, 'TR-1');
    ok('🔴 kit WO notice WITHOUT the flag is unchanged (no select-lots step)', !/Ready to Pick/.test(kitPlain) && /5\. Mark work order/.test(kitPlain));
    void buildConfirmLotsNotice;
  }

  // ── wiring (static) ──
  const sync = fs.readFileSync(path.join(__dirname, '../lib/cin7-transfer-sync.ts'), 'utf8');
  const rec = fs.readFileSync(path.join(__dirname, '../lib/fba-reconciler.ts'), 'utf8');
  const auto = fs.readFileSync(path.join(__dirname, '../api/fba/auto-submit.ts'), 'utf8');
  ok('sync: CONFIRM LOTS gate sits BEFORE the handoff queue push', sync.indexOf('useFloorSelection(transfer.transferNumber, kitParked)') > 0 && sync.indexOf('useFloorSelection(transfer.transferNumber, kitParked)') < sync.indexOf('pendingFbaHandoffs.push({'));
  ok('sync: confirm-lots failure is fail-CLOSED (gated = true, no old-label fallback)', /confirm-lots gate failed[\s\S]{0,600}gated = true/.test(sync));
  ok('reconciler: floor rows replace fbaItems with the floor selection', /isFloorSelectionRow\(row\.request_payload\)[\s\S]{0,700}fbaItems = fl\.items/.test(rec));
  ok('reconciler: floor branch runs AFTER the last-moment duplicate gate', rec.indexOf('LAST-MOMENT DUPLICATE GATE') > 0 && rec.indexOf('LAST-MOMENT DUPLICATE GATE') < rec.indexOf('fbaItems = fl.items'));
  ok('reconciler: non-fire → skipped + continue (never fires)', /if \(fl\.action !== 'fire'\) \{[\s\S]{0,400}continue;/.test(rec));
  ok('auto-submit: kit lot override only for lot_source floor', /!productData\.isKit \|\| \(lotSource === 'floor' && item\.lot\)/.test(auto));
  ok('auto-submit: lot_source propagates through self-chain', /lot_source: lotSource/.test(auto));

  console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
  if (fails) process.exitCode = 1;
})();
