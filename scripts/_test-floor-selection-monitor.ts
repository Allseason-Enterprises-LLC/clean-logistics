/**
 * Ready-to-pick lot monitor (interim alert). Read-only; ONE floor message per
 * distinct selection; silent when the selection fits the labels.
 * Run: npx tsx scripts/_test-floor-selection-monitor.ts
 */
import { monitorFloorSelections, type MonitorDeps, type MonitorRow } from '../lib/floor-selection-monitor';

let fails = 0;
const ok = (l: string, c: boolean, x = '') => { if (!c) fails++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };

const SEL_802 = [{ created_at: '2026-11-17T16:07:54', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-SRM-SNAILANTIA-2OZ; Location A01-05-06-D-03; 833 eaches; Lot Lot 24297C expires at 2027-10-31' }];
const SEL_821 = [{ created_at: '2026-11-19T18:26:52', username: 'Greg Granado', information: 'Selected locations for picking:<br>SKU CN-CAP-GARLICOREG-120BG; Location A01-03-06-E-03; 1260 eaches; Lot Lot 0426352 expires at 2028-05-31<br>SKU CN-CAP-GARLICOREG-120BG; Location A01-03-06-E-02; 980 eaches; Lot Lot 0426352 expires at 2028-05-31' }];

function harness(opts: { history: any[]; labels: any[]; prev?: any; fulfillment?: string; postOk?: boolean }) {
  const row: MonitorRow = { id: 'r1', cin7_transfer_number: 'TR-00802', shiphero_order_id: 'o1', shiphero_order_number: 'AMZ_CN-SRM-SNAILANTIA-2OZ_00802', request_payload: { partnerLineItems: [{ sku: 'X', quantity: 1 }], work_order: { ids: ['1'], status: 'COMPLETED', alerted_at: 'keep' }, ...(opts.prev ? { floor_selection: opts.prev } : {}) } };
  const posts: string[] = []; const saves: any[] = [];
  const deps: MonitorDeps = {
    changedOrders: async () => [{ id: 'o1', order_number: row.shiphero_order_number! }],
    rowsForOrders: async () => [row],
    readOrder: async () => ({ history: opts.history, fulfillmentStatus: opts.fulfillment ?? 'Wholesale', wholesaleStatus: 'ready_to_pick' }),
    labelsFor: async () => opts.labels,
    lotWhere: async (_s, lot) => (lot === '24135A' ? [{ location: 'A01-03-11-D-01', qty: 490 }] : []),
    saveSelection: async (_r, st) => { saves.push(st); },
    post: async (h) => { posts.push(h); return opts.postOk ?? true; },
    now: () => new Date('2026-12-02T20:00:00Z'),
  };
  return { deps, posts, saves };
}

const LABELS_802 = [{ sku: 'CN-SRM-SNAILANTIA-2OZ', lot: '24135A', expiresAt: '2027-06-30', units: 490 }, { sku: 'CN-SRM-SNAILANTIA-2OZ', lot: '24136A', expiresAt: '2027-06-30', units: 343 }];

(async () => {
  {
    const h = harness({ history: SEL_802, labels: LABELS_802 });
    const r = await monitorFloorSelections(h.deps, '2026-12-02T19:45:00Z');
    ok('🔴 TR-00802 shape (picked 2027-10-31, labels 2027-06-30) → ONE floor post', h.posts.length === 1 && r.mismatchesAlerted[0] === 'TR-00802');
    ok('…names the label lot and where it is', /24135A/.test(h.posts[0]) && /A01-03-11-D-01/.test(h.posts[0]));
    ok('…names the lot the floor picked + who', /24297C/.test(h.posts[0]) && /Greg Granado/.test(h.posts[0]));
    ok('…says re-select / do not ship, no engineering talk', /re-select the label lot/i.test(h.posts[0]) && !/reconciler|preflight|supabase|cron/i.test(h.posts[0]));
    ok('…selection saved with alerted_at + label_match=false', h.saves[0]?.label_match === false && !!h.saves[0]?.alerted_at);
  }
  {
    const h = harness({ history: SEL_802, labels: LABELS_802 });
    await monitorFloorSelections(h.deps, 'x');
    const again = harness({ history: SEL_802, labels: LABELS_802, prev: h.saves[0] });
    await monitorFloorSelections(again.deps, 'x');
    ok('🔴 same selection next tick → silent (one message per event)', again.posts.length === 0 && again.saves.length === 0);
  }
  {
    const h = harness({ history: SEL_821, labels: [{ sku: 'CN-CAP-GARLICOREG-120BG', lot: '0426352', expiresAt: '2028-05-31', units: 2240 }] });
    const r = await monitorFloorSelections(h.deps, 'x');
    ok('selection matches labels → no post, saved match=true', h.posts.length === 0 && r.matched.length === 1 && h.saves[0].label_match === true);
  }
  {
    const h = harness({ history: SEL_821, labels: [{ sku: 'CN-CAP-GARLICOREG-120BG', lot: 'OTHERLOT', expiresAt: '2028-05-31', units: 2240 }] });
    await monitorFloorSelections(h.deps, 'x');
    ok('different lot, SAME expiry → no alert (Amazon keys on expiry)', h.posts.length === 0);
  }
  {
    const h = harness({ history: SEL_821, labels: [] });
    const r = await monitorFloorSelections(h.deps, 'x');
    ok('no labels yet → no post (CONFIRM LOTS flow owns it), selection recorded', h.posts.length === 0 && r.unlabelled.length === 1 && h.saves.length === 1);
  }
  {
    const h = harness({ history: SEL_802, labels: LABELS_802, fulfillment: 'fulfilled' });
    await monitorFloorSelections(h.deps, 'x');
    ok('fulfilled order → ignored', h.posts.length === 0 && h.saves.length === 0);
  }
  {
    const h = harness({ history: [{ created_at: 't', username: 'x', information: 'Selected locations for picking:<br>new wording we do not know' }], labels: LABELS_802 });
    const r = await monitorFloorSelections(h.deps, 'x');
    ok('unrecognised selection text → no floor post, flagged unparsed', h.posts.length === 0 && r.unparsed.length === 1);
  }
  {
    const h = harness({ history: SEL_802, labels: LABELS_802, postOk: false });
    const r = await monitorFloorSelections(h.deps, 'x');
    ok('post not delivered → alerted_at null (retries next tick), error reported', h.saves[0].alerted_at === null && r.errors.length === 1);
  }
  {
    const h = harness({ history: [{ created_at: 't', username: 'x', information: 'Order status updated to default' }], labels: LABELS_802 });
    await monitorFloorSelections(h.deps, 'x');
    ok('no selection in history → nothing', h.posts.length === 0 && h.saves.length === 0);
  }
  {
    const h = harness({ history: SEL_802, labels: LABELS_802.map((l) => ({ ...l, units: Number.MAX_SAFE_INTEGER })) });
    await monitorFloorSelections(h.deps, 'x');
    ok('label units unknown → still alerts on a different EXPIRY', h.posts.length === 1);
  }
  console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
  if (fails) process.exitCode = 1;
})();
