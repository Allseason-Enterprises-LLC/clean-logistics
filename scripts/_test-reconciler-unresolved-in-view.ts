/**
 * Reconciler must never lose sight of an unresolved FBA bridge because it aged
 * out of the lookback window (TR-00490/00491, 2026-10-06: WOs completed on day
 * 9, row invisible, nothing fired). Run: npx tsx scripts/_test-reconciler-unresolved-in-view.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { UNRESOLVED_HANDOFF_STATUSES } from '../lib/fba-reconciler';

let fails = 0;
const ok = (l: string, c: boolean, x = '') => { if (!c) fails++; console.log(`${c ? 'PASS' : 'FAIL'}  ${l}${c ? '' : '  ' + x}`); };

const src = fs.readFileSync(path.join(__dirname, '../lib/fba-reconciler.ts'), 'utf8');
const fn = src.slice(src.indexOf('async function findCandidates'), src.indexOf('\n}\n', src.indexOf('async function findCandidates')) + 3);

ok('🔴 findCandidates runs a SECOND query for rows OLDER than the lookback', /\.lt\('synced_at', since\)/.test(fn));
// 2026-10-29: widened to STALE_ELIGIBLE (= UNRESOLVED + work_order_failed/voided_by_user) so
// retireStaleRows can age those out too; the WO gate stops any of them from firing.
ok('…restricted to unresolved-or-stale-eligible handoff statuses (never resolved ones)', /\.in\('last_fba_handoff_status', \[\.\.\.STALE_ELIGIBLE_STATUSES\]\)/.test(fn));
ok('unresolved set covers the states a parked/released/failed row can be in', ['pending', 'awaiting_work_order', 'awaiting_listing', 'handoff_failed', 'dispatch_failed'].every((s) => (UNRESOLVED_HANDOFF_STATUSES as readonly string[]).includes(s)));
ok('unresolved set does NOT include dispatched/handoff_ok (resolved rows must age out normally)', !['dispatched', 'handoff_ok', 'ok'].some((s) => (UNRESOLVED_HANDOFF_STATUSES as readonly string[]).includes(s)));
ok('results are de-duplicated by row id before the FBA-destination filter', /seen\.has\(r\.id\)/.test(fn) && fn.indexOf('seen.has') < fn.indexOf('isFbaDestination'));
// 2026-12-18 TR-01159: a released (pending) row at position 54 of 72 in-window rows was never seen.
ok('🔴 IN-window unresolved rows get their own query (newest-50 window cannot hide a released row)', /\.gte\('synced_at', since\)\s*\.in\('last_fba_handoff_status', \[\.\.\.STALE_ELIGIBLE_STATUSES\]\)[\s\S]{0,80}\.limit\(500\)/.test(fn));
ok('rows waiting on us (not parked) are ordered FIRST so BATCH_SIZE reaches them', /filter\(waitingOnUs\), \.\.\.\(recent\.data/.test(fn));
// 2026-12-26 TR-01192: released rows OLDER than the window sat behind 50 parked ones.
ok('🔴 OLD released/failed rows get their own query, parked statuses excluded, limit 500', /\.lt\('synced_at', since\)\s*\.in\('last_fba_handoff_status', STALE_ELIGIBLE_STATUSES\.filter\([^\n]*awaiting_work_order[^\n]*awaiting_listing[^\n]*\)\)[\s\S]{0,80}\.limit\(500\)/.test(fn));
ok('old released rows are merged first', /merged = \[\.\.\.\(oldWaitingOnUs\.data/.test(fn));
ok('old-but-unresolved rows are logged by transfer number (visible in the ledger)', /unresolved FBA bridge\(s\) older than/.test(fn));

console.log(`\n${fails === 0 ? 'ALL PASS' : fails + ' FAILURE(S)'}`);
if (fails) process.exitCode = 1;
