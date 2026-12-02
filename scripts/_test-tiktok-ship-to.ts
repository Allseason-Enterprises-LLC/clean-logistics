/**
 * TikTok FC ship-to for ShipHero (Ryan King template, 2026-11-30). Fixtures = real CIN7 ref/location rows (11/30).
 * Run: npx tsx scripts/_test-tiktok-ship-to.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildTikTokShipTo, stateCode, tiktokFcCode, TIKTOK_FC_PHONE, type Cin7Location } from '../lib/tiktok-ship-to';

let fails = 0;
const ok = (label: string, cond: boolean, detail: unknown = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  → ${JSON.stringify(detail)}`}`);
};

const L = (Name: string, AddressLine1: string, AddressLine2: string, AddressCitySuburb: string, AddressStateProvince: string, AddressZipPostCode: string): Cin7Location =>
  ({ Name, AddressLine1, AddressLine2, AddressCitySuburb, AddressStateProvince, AddressZipPostCode, AddressCountry: 'United States' });
const locs: Cin7Location[] = [
  L('TikTok Warehouse', '', '', '', '', ''),
  L('TikTok Warehouse - FC09_ATL2', '2105 Buford Highway', '', 'Buford', 'Georgia', '30518'),
  L('TikTok Warehouse - FC10_ORD2', '100 W. Compass Boulevard', 'Suite B', 'Joliet', 'Illinois', '60436'),
  L('TikTok Warehouse - FC12_HOU3', '13650 Pike Rd', 'Bldg 1', 'Stafford', 'Texas', '77477'),
  L('TikTok Warehouse - FC14_EWR4', '1001 W Middlesex Ave', '', 'Port Reading', 'New Jersey', '07064'),
  L('TikTok Warehouse - FC15_SEA1', '14801 Spring Street SW', 'Suite B', 'Lakewood', 'Washington', '98439'),
  L('TikTok Warehouse - FC99_XXX1', '1 Nowhere', '', 'Somewhere', 'Atlantis', '00000'),
  L('Amazon FBA Warehouse', '', '', '', '', ''),
];

// Ryan's template, exactly
const a = buildTikTokShipTo('TikTok Warehouse - FC09_ATL2', locs);
ok('FC09_ATL2 builds', a.ok, a);
if (a.ok) {
  ok('First Name = "Fulfilled By"', a.address.first_name === 'Fulfilled By', a.address);
  ok('Last Name = "TikTok GA"', a.address.last_name === 'TikTok GA', a.address);
  ok('Company = FC code', a.address.company === 'FC09_ATL2', a.address);
  ok('Address 1 from CIN7', a.address.address1 === '2105 Buford Highway', a.address);
  ok('no empty Address 2 sent', !('address2' in a.address), a.address);
  ok('City / State / Zip', a.address.city === 'Buford' && a.address.state === 'GA' && a.address.zip === '30518', a.address);
  ok('Phone 607-622-0614', a.address.phone === TIKTOK_FC_PHONE && TIKTOK_FC_PHONE === '607-622-0614', a.address);
  ok('Country US', a.address.country === 'US');
}
const b = buildTikTokShipTo('TikTok Warehouse - FC10_ORD2', locs);
ok('Suite # goes to Address 2 (FC10_ORD2 "Suite B")', b.ok && b.address.address2 === 'Suite B' && b.address.last_name === 'TikTok IL', b);
const c = buildTikTokShipTo('TikTok Warehouse - FC12_HOU3', locs);
ok('Bldg # goes to Address 2 (FC12_HOU3 "Bldg 1")', c.ok && c.address.address2 === 'Bldg 1' && c.address.state === 'TX', c);
const d = buildTikTokShipTo('TikTok Warehouse - FC14_EWR4', locs);
ok('leading-zero zip kept (07064)', d.ok && d.address.zip === '07064', d);
ok('two-word state → code (New Jersey → NJ)', d.ok && d.address.state === 'NJ' && d.address.last_name === 'TikTok NJ', d);
const z = buildTikTokShipTo('TikTok Warehouse - FC13_EWR3', [L('TikTok Warehouse - FC13_EWR3', '400 Fairway Ln', '', 'Old Bridge', 'New Jersey', '8857')]);
ok('zip that lost its leading zero (CIN7 "8857") → 08857', z.ok && z.address.zip === '08857', z);

// failures keep the old Vegas ship-to (caller) and say why
ok('generic "TikTok Warehouse" (Option A, pre-FC) → not ok', !buildTikTokShipTo('TikTok Warehouse', locs).ok);
ok('unknown state → not ok', !buildTikTokShipTo('TikTok Warehouse - FC99_XXX1', locs).ok);
ok('FC not in CIN7 locations → not ok', !buildTikTokShipTo('TikTok Warehouse - FC77_ABC1', locs).ok);
ok('Amazon destination → not a TikTok FC', tiktokFcCode('Amazon FBA Warehouse') === null);
ok('FC code parse', tiktokFcCode('TikTok Warehouse - FC36_ONT10') === 'FC36_ONT10');
ok('state codes', stateCode('California') === 'CA' && stateCode('ga') === 'GA' && stateCode('Washington') === 'WA' && stateCode('') === null);

// wiring in the sync (source checks)
const src = fs.readFileSync(path.join(__dirname, '../lib/cin7-transfer-sync.ts'), 'utf8');
ok('sync passes the TikTok ship-to into the order', src.includes('input: buildShipHeroTransferOrderInput(transfer, shipTo)'));
ok('Vegas address stays the fallback', src.includes('shippingAddress: shipTo ?? {'));
ok('locations fetched at most once per run', src.includes('if (!cin7Locations) {'));
ok('a missing address is reported, never silent', src.includes('warehouse must enter the FC address'));

console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILED`);
process.exit(fails ? 1 : 0);
