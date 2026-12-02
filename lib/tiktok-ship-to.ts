/**
 * ShipHero ship-to for CIN7 transfers to a TikTok FBT FC (Ryan King, 2026-11-30).
 *
 * Before this, every transfer order got OUR Vegas address and the warehouse typed the FC address
 * by hand into ShipHero's Shipping Address, once per order. Template he uses:
 *   First "Fulfilled By" · Last "TikTok <ST>" · Company = FC code · Address/City/State/Zip = CIN7
 *   location address · Phone 607-622-0614 (same for every FC).
 * Source = the CIN7 location ("TikTok Warehouse - FC09_ATL2"), whose address matched TikTok's own
 * warehouse record for all 17 FCs on 2026-11-30.
 */
import type { ShipHeroOrderAddressInput } from './cin7-transfer-types';

export const TIKTOK_FC_PHONE = '607-622-0614';
const FC_RE = /\bFC\d{2}_[A-Z]{3}\d{1,2}\b/;

const US_STATES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT',
  delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL',
  indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD',
  massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT',
  nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA',
  'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

export function stateCode(s: string | null | undefined): string | null {
  const v = String(s ?? '').trim();
  if (/^[A-Za-z]{2}$/.test(v)) return v.toUpperCase();
  return US_STATES[v.toLowerCase()] ?? null;
}

/** "TikTok Warehouse - FC09_ATL2" → "FC09_ATL2"; generic "TikTok Warehouse" → null. */
export function tiktokFcCode(destinationName: string | null | undefined): string | null {
  const d = String(destinationName ?? '');
  if (!/tiktok/i.test(d)) return null;
  return d.match(FC_RE)?.[0] ?? null;
}

export interface Cin7Location {
  Name: string; AddressLine1?: string; AddressLine2?: string; AddressCitySuburb?: string;
  AddressStateProvince?: string; AddressZipPostCode?: string; AddressCountry?: string;
}

export type ShipToResult = { ok: true; address: ShipHeroOrderAddressInput } | { ok: false; reason: string };

/** Pure. Any missing piece → not ok (caller keeps the old behaviour and reports it loudly). */
export function buildTikTokShipTo(destinationName: string, locations: Cin7Location[]): ShipToResult {
  const fc = tiktokFcCode(destinationName);
  if (!fc) return { ok: false, reason: `no FC code in destination '${destinationName}'` };
  const loc = locations.find((l) => String(l.Name).trim().toLowerCase() === destinationName.trim().toLowerCase());
  if (!loc) return { ok: false, reason: `CIN7 location '${destinationName}' not found` };
  const a1 = String(loc.AddressLine1 ?? '').trim(), city = String(loc.AddressCitySuburb ?? '').trim();
  // US zips are 5 digits. Spreadsheet imports drop the leading zero (12 NJ FCs came in as '8857', 2026-12-01).
  const zipRaw = String(loc.AddressZipPostCode ?? '').trim();
  const zip = /^\d{3,4}$/.test(zipRaw) ? zipRaw.padStart(5, '0') : zipRaw;
  const st = stateCode(loc.AddressStateProvince);
  const missing = [!a1 && 'address', !city && 'city', !st && `state ('${loc.AddressStateProvince ?? ''}')`, !zip && 'zip'].filter(Boolean);
  if (missing.length) return { ok: false, reason: `CIN7 location '${destinationName}' missing ${missing.join(', ')}` };
  const a2 = String(loc.AddressLine2 ?? '').trim();
  return {
    ok: true,
    address: {
      first_name: 'Fulfilled By',
      last_name: `TikTok ${st}`,
      company: fc,
      address1: a1,
      ...(a2 ? { address2: a2 } : {}),
      city, state: st!, zip, country: 'US',
      phone: TIKTOK_FC_PHONE,
    },
  };
}
