/**
 * Floor lot selection parser + validator — built from REAL ShipHero history
 * text pulled 2026-12-02 (TR-00802, TR-00821, TR-00846, TR-00699).
 * If ShipHero changes the wording, these fail loudly and nothing is labelled
 * on a guessed lot.
 *
 * Run: npx tsx scripts/_test-floor-lot-selection.ts
 */
import {
  parseSelectionHistory, latestSelection, validateSelection, toFloorLotItems, selectionKey, compareSelectionToLabels,
} from '../lib/floor-lot-selection';

let fails = 0;
const ok = (l: string, c: boolean, x = '') => { if (!c) fails++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };

// Verbatim ShipHero order_history entries.
const H802 = [
  { created_at: '2026-11-17T15:08:54', username: 'Greg Granado', information: 'Wholesale staging location updated to WHL003' },
  { created_at: '2026-11-17T15:15:21', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-SRM-SNAILANTIA-2OZ; Location A01-02-10-D-03; 735 eaches; Lot Lot 24136A expires at 2027-06-30<br>SKU CN-SRM-SNAILANTIA-2OZ; Location A01-03-11-D-01; 98 eaches; Lot Lot 24135A expires at 2027-06-30' },
  { created_at: '2026-11-17T16:07:54', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-SRM-SNAILANTIA-2OZ; Location A01-05-06-D-03; 833 eaches; Lot Lot 24297C expires at 2027-10-31' },
];
const H821 = [{ created_at: '2026-11-19T18:26:52', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-CAP-GARLICOREG-120BG; Location A01-03-06-E-03; 1260 eaches; Lot Lot 0426352 expires at 2028-05-31<br>SKU CN-CAP-GARLICOREG-120BG; Location A01-03-06-E-02; 980 eaches; Lot Lot 0426352 expires at 2028-05-31' }];
const H699 = [{ created_at: '2026-11-06T17:51:24', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-KIT-CAP-GARLICOREG-60CT-2PK; Location A01-01-01-A-04; 200 eaches; Lot Lot 0426354 expires at 2028-05-31' }];
const TODAY = '2026-12-02';

// ── parse ──
{
  const ev = parseSelectionHistory(H802);
  ok('TR-00802: two selection events found (non-selection history ignored)', ev.length === 2, String(ev.length));
  ok('…first event: 2 lines, 735 + 98', ev[0].lines.length === 2 && ev[0].lines[0].qty === 735 && ev[0].lines[1].qty === 98);
  ok('…"Lot Lot 24136A" → lot 24136A, expiry 2027-06-30, location A01-02-10-D-03',
    ev[0].lines[0].lot === '24136A' && ev[0].lines[0].expiresAt === '2027-06-30' && ev[0].lines[0].location === 'A01-02-10-D-03');
  const last = latestSelection(H802)!;
  ok('🔴 latest selection wins (re-selected 52 min later → 833 × 24297C)', last.lines.length === 1 && last.lines[0].lot === '24297C' && last.lines[0].qty === 833);
  ok('…by user', last.user === 'Greg Granado');
}
{
  const s = latestSelection(H821)!;
  const items = toFloorLotItems(s);
  ok('TR-00821: one lot over two locations → one item 2,240 × 0426352', items.length === 1 && items[0].quantity === 2240 && items[0].lot === '0426352');
}
{
  const s = latestSelection(H699)!;
  ok('TR-00699 kit SKU parsed', s.lines[0].sku === 'CN-KIT-CAP-GARLICOREG-60CT-2PK' && s.lines[0].lot === '0426354');
}
ok('no selection entry → null', latestSelection([{ created_at: 'x', username: null, information: 'Order status updated to default' }]) === null);
{
  const s = latestSelection([{ created_at: '2026-12-02T01:00:00', username: 'x', information: 'Selected locations for picking:<br>SKU CN-X; Bin A01; 10 units; Batch 123' }])!;
  ok('🔴 unrecognised wording → event marked unparsed (never guessed)', s.unparsed.length === 1 && s.lines.length === 0);
  const v = validateSelection(s, [{ sku: 'CN-X', quantity: 10 }], {}, TODAY);
  ok('…and validation fails with UNPARSED', !v.ok && v.issues[0].code === 'UNPARSED');
}
{
  const s = latestSelection([{ created_at: 't', username: 'x', information: 'Selected locations for picking:<br>SKU CN-A; Location A01-01-01-A-01; 50 eaches; Lot Lot L1 expires at 2028-01-31<br>SKU CN-A; Location ???; garbage' }])!;
  ok('one good + one bad line → whole event unparsed-flagged', s.unparsed.length === 1 && s.lines.length === 1);
  ok('…validation refuses the whole selection', !validateSelection(s, [{ sku: 'CN-A', quantity: 50 }], {}, TODAY).ok);
}

// ── validate ──
{
  const v = validateSelection(latestSelection(H821), [{ sku: 'CN-CAP-GARLICOREG-120BG', quantity: 2240 }], { 'CN-CAP-GARLICOREG-120BG': 70 }, TODAY);
  ok('TR-00821 real selection: valid (2,240 = 32 cases of 70, 2028 expiry, A-bins)', v.ok, JSON.stringify(v.issues));
}
{
  const v = validateSelection(latestSelection(H821), [{ sku: 'CN-CAP-GARLICOREG-120BG', quantity: 2400 }], { 'CN-CAP-GARLICOREG-120BG': 70 }, TODAY);
  ok('🔴 short selection (2,240 of 2,400) → QTY_MISMATCH, never labels a guessed gap', !v.ok && v.issues.some((i) => i.code === 'QTY_MISMATCH'));
}
{
  const v = validateSelection(latestSelection(H802), [{ sku: 'CN-SRM-SNAILANTIA-2OZ', quantity: 833 }], { 'CN-SRM-SNAILANTIA-2OZ': 49 }, TODAY);
  ok('TR-00802 latest: 833 = 17 × 49 → valid', v.ok, JSON.stringify(v.issues));
}
{
  const v = validateSelection(latestSelection(H802), [{ sku: 'CN-SRM-SNAILANTIA-2OZ', quantity: 833 }], { 'CN-SRM-SNAILANTIA-2OZ': 50 }, TODAY);
  ok('not a whole number of cases → NOT_FULL_CASES', !v.ok && v.issues.some((i) => i.code === 'NOT_FULL_CASES'));
}
{
  const v = validateSelection(latestSelection(H802), [{ sku: 'CN-SRM-SNAILANTIA-2OZ', quantity: 833 }], {}, '2027-08-01');
  ok('🔴 < 105 days to expiry → EXPIRY_TOO_SHORT', !v.ok && v.issues.some((i) => i.code === 'EXPIRY_TOO_SHORT'));
}
{
  const s = latestSelection([{ created_at: 't', username: 'x', information: 'Selected locations for picking:<br>SKU CN-A; Location Returns; 50 eaches; Lot Lot L1 expires at 2028-01-31' }]);
  ok('🔴 Returns bin → NON_SELLABLE_BIN', validateSelection(s, [{ sku: 'CN-A', quantity: 50 }], {}, TODAY).issues.some((i) => i.code === 'NON_SELLABLE_BIN'));
}
{
  const s = latestSelection([{ created_at: 't', username: 'x', information: 'Selected locations for picking:<br>SKU CN-A; Location B01-01-11-A-05; 50 eaches; Lot Lot L1 expires at 2028-01-31' }]);
  ok('🔴 B-prefix pick bin → PICKABLE_BIN', validateSelection(s, [{ sku: 'CN-A', quantity: 50 }], {}, TODAY).issues.some((i) => i.code === 'PICKABLE_BIN'));
}
{
  const s = latestSelection([{ created_at: 't', username: 'x', information: 'Selected locations for picking:<br>SKU CN-OTHER; Location A01; 50 eaches; Lot Lot L1 expires at 2028-01-31' }]);
  const v = validateSelection(s, [{ sku: 'CN-A', quantity: 50 }], {}, TODAY);
  ok('wrong SKU selected → UNEXPECTED_SKU + QTY_MISMATCH', v.issues.some((i) => i.code === 'UNEXPECTED_SKU') && v.issues.some((i) => i.code === 'QTY_MISMATCH'));
}
ok('no selection → NO_SELECTION', validateSelection(null, [{ sku: 'CN-A', quantity: 1 }], {}, TODAY).issues[0].code === 'NO_SELECTION');

// ── key ──
ok('selectionKey changes when the floor re-selects', selectionKey(parseSelectionHistory(H802)[0]) !== selectionKey(latestSelection(H802)));
ok('selectionKey stable for the same selection', selectionKey(latestSelection(H821)) === selectionKey(latestSelection(H821)));

// ── compare with labels (interim alert) ──
{
  // TR-00802 reality: labels on 24135A + 24136A (both 2027-06-30); floor finally picked 24297C (2027-10-31).
  const labels = [{ sku: 'CN-SRM-SNAILANTIA-2OZ', lot: '24135A', expiresAt: '2027-06-30', units: 490 }, { sku: 'CN-SRM-SNAILANTIA-2OZ', lot: '24136A', expiresAt: '2027-06-30', units: 343 }];
  const c = compareSelectionToLabels(latestSelection(H802)!, labels);
  ok('🔴 TR-00802: floor picked 2027-10-31, labels are 2027-06-30 → mismatch', !c.match && c.extra[0].expiresAt === '2027-10-31' && c.extra[0].selected === 833 && c.extra[0].labelled === 0);
  const first = compareSelectionToLabels(parseSelectionHistory(H802)[0], labels);
  ok('…its FIRST selection (same expiry, other lot split) matched', first.match);
}
{
  const c = compareSelectionToLabels(latestSelection(H821)!, [{ sku: 'CN-CAP-GARLICOREG-120BG', lot: '0426352', expiresAt: '2028-05-31', units: 2240 }]);
  ok('TR-00821 selection = labels → match', c.match);
}

console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
if (fails) process.exitCode = 1;
