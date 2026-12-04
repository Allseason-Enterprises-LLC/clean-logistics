/**
 * Pull case pack dims, expiration, and product data from ShipHero.
 * Parses product_note field for box dimensions.
 */

const SHIPHERO_API = 'https://public-api.shiphero.com/graphql';

import type { LotAvailability } from './lot-allocation';

interface CasePackData {
  caseQuantity: number;
  boxLength: number;
  boxWidth: number;
  boxHeight: number;
  boxWeightLbs: number;
}

interface ProductData {
  sku: string;
  name: string;
  unitWeight: number;
  casePack: CasePackData | null;
  expirationDate: string | null;
  lotNumber: string | null;
  isKit: boolean;
  /** Raw ShipHero product_note — preflight quotes it back to the floor. */
  productNote: string | null;
  /** ShipHero product barcode FIELD (data entry — can be stale; see printed-barcode.ts). */
  barcode: string | null;
  /** ShipHero product image URLs. The back-of-pack photo shows the barcode actually printed. */
  images?: string[];
}

/**
 * Parse ShipHero product_note for case pack dimensions.
 *
 * Accepts both common label formats observed in the wild:
 *
 *   Format A:                          Format B (Case Spec):
 *     Box Weight: 22 Lbs                 Case Spec:
 *     Box Size: 16 x 20 x 5 inches       Qty per case: 60
 *     Quantity per Case: 90 bottles      Weight: 35 lbs
 *                                        Dims: 20 x 14 x 6
 *
 * Match is case-insensitive, tolerates extra/missing units, and only requires
 * that we end up with both a positive case quantity and a length dimension.
 */
function parseCasePackFromNote(note: string | null): CasePackData | null {
  if (!note) return null;

  let boxWeight = 0;
  let boxLength = 0;
  let boxWidth = 0;
  let boxHeight = 0;
  let caseQuantity = 0;

  // Box Weight  /  Weight
  const weightMatch =
    note.match(/Box\s*Weight[:\s]*(\d+\.?\d*)\s*(Lbs?|pounds?)?/i) ||
    note.match(/(?:^|\n)\s*Weight[:\s]*(\d+\.?\d*)\s*(Lbs?|pounds?)?/i);
  if (weightMatch) {
    boxWeight = parseFloat(weightMatch[1]);
  }

  // Box Size  /  Dims  /  Dimensions  (L x W x H)
  const sizeMatch =
    note.match(/Box\s*Size[:\s]*(\d+\.?\d*)\s*x\s*(\d+\.?\d*)\s*x\s*(\d+\.?\d*)\s*(inches?|in)?/i) ||
    note.match(/Dim(?:ension)?s?[:\s]*(\d+\.?\d*)\s*x\s*(\d+\.?\d*)\s*x\s*(\d+\.?\d*)\s*(inches?|in)?/i);
  if (sizeMatch) {
    boxLength = parseFloat(sizeMatch[1]);
    boxWidth = parseFloat(sizeMatch[2]);
    boxHeight = parseFloat(sizeMatch[3]);
  }

  // Quantity per Case  /  Qty per case  /  Case Qty
  const qtyMatch =
    note.match(/Quantity\s*per\s*Case[:\s]*(\d+)\s*(bottles?|units?|pcs?|ea)?/i) ||
    note.match(/Qty\s*per\s*case[:\s]*(\d+)\s*(bottles?|units?|pcs?|ea)?/i) ||
    note.match(/Case\s*Qty[:\s]*(\d+)\s*(bottles?|units?|pcs?|ea)?/i);
  if (qtyMatch) {
    caseQuantity = parseInt(qtyMatch[1]);
  }

  if (caseQuantity > 0 && boxLength > 0) {
    return { caseQuantity, boxLength, boxWidth, boxHeight, boxWeightLbs: boxWeight };
  }

  return null;
}

/**
 * Pick the earliest active expiration (and matching lot name) from a list of
 * ShipHero expiration_lots edges. Kits ship soonest-expiring unit first, so the
 * earliest expiry is what FBA must see to enforce FBA_INB_0181 (≥105 days).
 *
 * Returns nulls if no active lot has a valid expires_at.
 */
function pickEarliestActiveLot(
  edges: any[]
): { expirationDate: string | null; lotNumber: string | null } {
  let bestDate: string | null = null;
  let bestName: string | null = null;
  for (const e of edges || []) {
    const node = e?.node;
    if (!node?.is_active || !node?.expires_at) continue;
    if (bestDate === null || node.expires_at < bestDate) {
      bestDate = node.expires_at;
      bestName = node.name || null;
    }
  }
  return { expirationDate: bestDate, lotNumber: bestName };
}

/**
 * Get full product data from ShipHero including case pack and expiration.
 *
 * Kits/bundles (kit: true) do NOT carry their own expiration lots — lots live
 * on the underlying component SKUs. For kits we resolve expiration by querying
 * lots on each component and picking the earliest active expiry across them
 * (the worst case is what governs Amazon's 105-day requirement, since every
 * component travels with the kit). Without this lookup, kit shipments come
 * back with expirationDate=null and the FBA workflow silently fails at the
 * setPackingInformation step — see TR-00146 (2026-06-12).
 */
/**
 * Cheap, single-purpose read of ShipHero's `kit` flag for one SKU. Used by the
 * work-order gate (lib/kit-detection.ts) as the authoritative "is this a kit?"
 * signal. Returns false for an unknown SKU; throws on transport/GraphQL errors
 * so the caller can decide (kit-detection treats a throw as "unknown").
 */
export async function getProductKitFlag(shipheroToken: string, sku: string): Promise<boolean> {
  const query = `{ products(sku: "${sku}") { data(first: 1) { edges { node { sku kit } } } } }`;
  const response = await fetch(SHIPHERO_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${shipheroToken}` },
    body: JSON.stringify({ query }),
  });
  const json: any = await response.json();
  if (json.errors) {
    throw new Error(`ShipHero kit-flag query error: ${JSON.stringify(json.errors)}`);
  }
  const node = json.data?.products?.data?.edges?.[0]?.node;
  return node?.kit === true || node?.kit === 'true';
}

export async function getShipHeroProductData(
  shipheroToken: string,
  sku: string
): Promise<ProductData> {
  // Pull product details, kit info, and (if non-kit) lots in one round-trip.
  // ⚠️ expiration_lots page size is 100, NOT 10 (TR-00594, 2026-10-20). Inactive
  // (quarantined/expired) lots stay listed, oldest first. Once a SKU had 10 dead
  // lots, its only ACTIVE lot was row 11 -> never seen -> expirationDate=null ->
  // every auto-submit for the SKU failed "No expiration date found in ShipHero".
  // Guard: scripts/_test-expiration-lot-page-size.ts.
  const productQuery = `{
    products(sku: "${sku}") {
      data(first: 1) {
        edges {
          node {
            sku
            name
            kit
            kit_components {
              sku
              quantity
            }
            product_note
            barcode
            images {
              src
            }
            dimensions {
              length
              width
              height
              weight
            }
          }
        }
      }
    }
    expiration_lots(sku: "${sku}") {
      data(first: 100) {
        edges {
          node {
            name
            sku
            expires_at
            is_active
          }
        }
      }
    }
  }`;

  const response = await fetch(SHIPHERO_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${shipheroToken}`,
    },
    body: JSON.stringify({ query: productQuery }),
  });

  const json: any = await response.json();
  if (json.errors) {
    throw new Error(`ShipHero query error: ${JSON.stringify(json.errors)}`);
  }

  const product = json.data?.products?.data?.edges?.[0]?.node;
  if (!product) {
    throw new Error(`Product ${sku} not found in ShipHero`);
  }

  // Parse case pack from product note (kit's own packaging spec — a kit's
  // box dimensions differ from its components, so we always read this from
  // the kit SKU itself, never from a component).
  const casePack = parseCasePackFromNote(product.product_note);

  // Resolve expiration. For kits, lots live on component SKUs; for non-kits,
  // the top-level expiration_lots query already has what we need.
  let expirationDate: string | null = null;
  let lotNumber: string | null = null;

  const isKit = product.kit === true || product.kit === 'true';
  const components: Array<{ sku: string; quantity: number }> =
    Array.isArray(product.kit_components) ? product.kit_components : [];

  if (isKit && components.length > 0) {
    // Query lots for each component and pick the earliest active expiry
    // across the entire kit. This is the worst-case expiry that FBA must
    // honor — every component ships together inside the kit.
    const componentLots: any[] = [];
    for (const comp of components) {
      if (!comp?.sku) continue;
      const compQuery = `{
        expiration_lots(sku: "${comp.sku}") {
          data(first: 100) {
            edges {
              node {
                name
                sku
                expires_at
                is_active
              }
            }
          }
        }
      }`;
      const compResp = await fetch(SHIPHERO_API, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${shipheroToken}`,
        },
        body: JSON.stringify({ query: compQuery }),
      });
      const compJson: any = await compResp.json();
      if (compJson.errors) {
        throw new Error(
          `ShipHero kit-component lot query error for ${comp.sku}: ${JSON.stringify(compJson.errors)}`
        );
      }
      const compEdges = compJson.data?.expiration_lots?.data?.edges || [];
      const pick = pickEarliestActiveLot(compEdges);
      if (pick.expirationDate) {
        componentLots.push({ component: comp.sku, ...pick });
        // Track running earliest across all components
        if (expirationDate === null || pick.expirationDate < expirationDate) {
          expirationDate = pick.expirationDate;
          lotNumber = pick.lotNumber;
        }
      }
    }
    if (!expirationDate) {
      throw new Error(
        `Kit ${sku} has no active expiration lot on any component (${components
          .map((c) => c.sku)
          .join(', ')}). FBA requires expiration ≥105 days — block the handoff.`
      );
    }
  } else {
    // Non-kit: use lots on the SKU itself.
    const edges = json.data?.expiration_lots?.data?.edges || [];
    const pick = pickEarliestActiveLot(edges);
    expirationDate = pick.expirationDate;
    lotNumber = pick.lotNumber;
  }

  // Unit weight
  const weight = product.dimensions?.weight;
  const unitWeight = weight ? parseFloat(weight.replace(/[^\d.]/g, '')) : 0;

  return {
    sku: product.sku,
    name: product.name,
    unitWeight,
    casePack,
    expirationDate,
    lotNumber,
    isKit,
    productNote: product.product_note ?? null,
    barcode: product.barcode ?? null,
    images: Array.isArray(product.images) ? product.images.map((i: any) => String(i?.src || '')).filter(Boolean) : [],
  };
}

export interface KitComponent { sku: string; quantity: number }

/**
 * Convert COMPONENT lot availability into KIT lot availability.
 *
 * A kit holds no inventory of its own in ShipHero — its components do. Any
 * stock check that queries `warehouse_products` for a kit SKU gets 0 and
 * concludes "out of stock" for a product that is fully buildable.
 *
 * TR-00539 (2026-10-08): `CN-CAP-LIPOGLUT-90CT-R2` read 0 units while its core
 * `CN-CAP-LIPOGLUT-90CT` held 21,924 in A-prefix bulk. The preflight gate
 * blocked the transfer and issued the floor a MOVE STOCK work order that could
 * never be satisfied — there was nothing to move. Weston: "the system needs to
 * be able to be smart enough to create a shipment when the core sku has the
 * inventory even if the kit doesn't."
 *
 * Rules:
 * - buildable kits per lot = floor(componentUnits / unitsPerKit) — PARTIAL KITS
 *   NEVER COUNT, same discipline as whole-cases-only.
 * - multi-component kits bind on the SCARCEST component (min across
 *   components), never the sum, and report the EARLIEST expiry — the worst case
 *   that FBA must honour, matching the kit-aware expiry logic above.
 * - per-lot granularity is preserved so FEFO and lot-splitting still work.
 * - fail OPEN (return []) on a component read error: "unknown", never invented
 *   stock. The caller treats empty as not-read and the allocator decides at
 *   fire time.
 */
export async function resolveKitLotAvailability(
  components: KitComponent[],
  readComponentLots: (sku: string) => Promise<LotAvailability[]>,
): Promise<LotAvailability[]> {
  const comps = (components || []).filter((c) => c?.sku);
  if (!comps.length) return [];

  // lot name → buildable kits per component, plus the earliest expiry seen.
  const perComponent: Array<Map<string, LotAvailability>> = [];
  for (const comp of comps) {
    const unitsPerKit = Math.max(1, Number(comp.quantity) || 1);
    let lots: LotAvailability[];
    try {
      lots = await readComponentLots(comp.sku);
    } catch (e: any) {
      console.warn(`[kit-stock] ${comp.sku}: component lot read failed — kit availability unknown: ${e?.message || e}`);
      return [];
    }
    const m = new Map<string, LotAvailability>();
    for (const l of lots || []) {
      if (!l?.name) continue;
      const kits = Math.floor((l.availableQty || 0) / unitsPerKit);
      if (kits <= 0) continue;
      const cur = m.get(l.name);
      if (cur) {
        cur.availableQty += kits;
        if (l.expiresAt && l.expiresAt < cur.expiresAt) cur.expiresAt = l.expiresAt;
      } else {
        m.set(l.name, { name: l.name, expiresAt: l.expiresAt, availableQty: kits });
      }
    }
    perComponent.push(m);
  }

  // Single component (the overwhelmingly common case: an R-suffix rework or a
  // multipack of one core) → its per-lot rows ARE the kit's, already divided.
  if (perComponent.length === 1) {
    return Array.from(perComponent[0].values());
  }

  // Multi-component: the kit cannot be built beyond its scarcest part. Lots are
  // component-specific so they cannot be intersected by name; collapse to one
  // synthetic row keyed on the limiting component's lot, carrying the earliest
  // expiry across all components.
  const totals = perComponent.map((m) => Array.from(m.values()).reduce((n, l) => n + l.availableQty, 0));
  const buildable = Math.min(...totals);
  const allLots = perComponent.flatMap((m) => Array.from(m.values()));
  if (!allLots.length) return [];
  const earliest = allLots.reduce((a, b) => (a.expiresAt && b.expiresAt && a.expiresAt <= b.expiresAt ? a : b));
  const limitingIdx = totals.indexOf(buildable);
  const limitingLots = Array.from(perComponent[limitingIdx].values());
  if (buildable <= 0) {
    return limitingLots.map((l) => ({ ...l, availableQty: 0, expiresAt: earliest.expiresAt }));
  }
  // Attribute the buildable count to the limiting component's lots, earliest first.
  const sorted = limitingLots.slice().sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)));
  const out: LotAvailability[] = [];
  let left = buildable;
  for (const l of sorted) {
    if (left <= 0) break;
    const take = Math.min(left, l.availableQty);
    out.push({ name: l.name, expiresAt: earliest.expiresAt, availableQty: take });
    left -= take;
  }
  return out;
}

/**
 * Per-lot availability for a SKU, aggregated across warehouse locations.
 *
 * ShipHero's `Lot` type has NO quantity field — per-lot quantity must be
 * derived from warehouse_products → locations → expiration_lot (verified
 * against the live schema 2026-07-22). Locations with expiration_lot: null
 * (untracked stock) and inactive lots are excluded.
 *
 * KITS ARE RESOLVED THROUGH THEIR COMPONENTS (added 2026-10-08, TR-00539):
 * a kit SKU has no inventory of its own, so querying it directly returns 0.
 * See `resolveKitLotAvailability`.
 *
 * PICKABLE (DTC) LOCATIONS ARE EXCLUDED (added 2026-08-20 per Weston):
 * B-prefix pick bins (location.pickable=true) hold DTC fulfillment stock.
 * FBA transfers must plan against BULK (non-pickable, A-prefix) stock only —
 * otherwise the plan sizes itself against units the FEFO allocator (which
 * already uses location_type: NON_PICKABLE) will never pick, and the
 * warehouse would have to raid DTC pick bins and re-slot afterwards.
 * Example: TR-00340 planned 370 boxes instead of 325 because 1,547 units of
 * lot 6E0224 sat in pick bin B01-02-04-A-01.
 */
/**
 * Bins whose stock must NEVER be planned into an FBA shipment.
 *
 * WHY THIS EXISTS (TR-00567, 2026-10-12): `getLotBreakdown` excluded only
 * `location.pickable === true`. A bin named `Returns` is NOT pickable, so 134u
 * of lot 5L0473 read as ordinary eligible bulk — and because that lot carried
 * the earliest expiry, FEFO would have shipped returned stock FIRST.
 *
 * Standing instruction from the floor (Katherine, 2026-10-12):
 *   "Do not ship stock from Returns bin."
 *
 * ShipHero's Location type exposes no sellable/quarantine/disposition flag
 * (only `name` and `pickable`), so NAME MATCHING is the only available signal.
 * Keep the list conservative — a false positive hides real sellable stock and
 * produces a phantom shortfall, which is its own incident. Every skip is
 * logged with bin name and quantity.
 *
 * Word-boundary matched so a legitimate bin like `A01-RETURNED-GOODS-STAGING`
 * is caught, while an aisle code that merely contains the letters is not.
 */
export const NON_SELLABLE_BIN_PATTERNS: readonly RegExp[] = [
  /\breturns?\b/i,
  /\breturned\b/i,
  /\bquarantine\b/i,
  /\bdamage[ds]?\b/i,
  /\bexpired\b/i,
  /\brecall(ed)?\b/i,
];

/** True when a ShipHero bin name marks stock that must not go to FBA. */
export function isNonSellableBin(locationName?: string | null): boolean {
  if (!locationName) return false;
  return NON_SELLABLE_BIN_PATTERNS.some((re) => re.test(locationName));
}

export async function getLotBreakdown(
  shipheroToken: string,
  sku: string,
  opts: { includePickable?: boolean; _noKitRecurse?: boolean } = {},
): Promise<LotAvailability[]> {
  const query = `{
    products(sku: "${sku}") {
      data(first: 1) {
        edges {
          node {
            kit
            kit_components { sku quantity }
          }
        }
      }
    }
    warehouse_products(sku: "${sku}") {
      data(first: 5) {
        edges {
          node {
            sku
            locations(first: 200) {
              edges {
                node {
                  quantity
                  location { name pickable }
                  expiration_lot { name expires_at is_active }
                }
              }
            }
          }
        }
      }
    }
  }`;

  const resp = await fetch(SHIPHERO_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${shipheroToken}`,
    },
    body: JSON.stringify({ query }),
  });
  const json: any = await resp.json();
  if (json.errors) {
    throw new Error(`ShipHero lot breakdown error for ${sku}: ${JSON.stringify(json.errors)}`);
  }

  // KIT → resolve through components. A kit's own warehouse_products rows are
  // always empty, so without this every kitted transfer reads "0 in bulk".
  // `_noKitRecurse` stops a malformed kit that lists itself as a component.
  const prod = json.data?.products?.data?.edges?.[0]?.node;
  const isKit = prod?.kit === true || prod?.kit === 'true';
  const kitComponents: KitComponent[] = Array.isArray(prod?.kit_components) ? prod.kit_components : [];
  if (isKit && kitComponents.length > 0 && !opts._noKitRecurse) {
    const names = kitComponents.map((c) => `${c.sku}×${c.quantity ?? 1}`).join(', ');
    console.log(`[lot-breakdown] ${sku}: KIT — resolving availability through components (${names})`);
    const resolved = await resolveKitLotAvailability(kitComponents, (compSku) =>
      getLotBreakdown(shipheroToken, compSku, { ...opts, _noKitRecurse: true }),
    );
    const total = resolved.reduce((n, l) => n + l.availableQty, 0);
    console.log(`[lot-breakdown] ${sku}: KIT buildable = ${total} kit(s) across ${resolved.length} lot(s)`);
    return resolved;
  }

  const byLot = new Map<string, LotAvailability>();
  let pickableSkipped = 0;
  let nonSellableSkipped = 0;
  for (const we of json.data?.warehouse_products?.data?.edges || []) {
    for (const le of we.node?.locations?.edges || []) {
      const n = le.node;
      const lot = n?.expiration_lot;
      if (!lot?.name || !lot.is_active || !lot.expires_at) continue;
      // Skip NON-SELLABLE bins (added 2026-10-12, TR-00567). The pickable flag
      // is NOT sufficient: a `Returns` bin is non-pickable, so it read as
      // ordinary eligible bulk. On TR-00567 lot 5L0473 held 134u in a bin
      // literally named `Returns` and — because it carried the EARLIEST expiry
      // (2028-02-28) — FEFO would have consumed it FIRST, putting returned
      // stock on the first Amazon shipment.
      // Standing instruction from Katherine (floor), 2026-10-12:
      // "Do not ship stock from Returns bin."
      // Matched on bin NAME because ShipHero exposes no sellable/quarantine
      // flag on Location. Keep this list conservative and log every skip.
      if (isNonSellableBin(n?.location?.name)) {
        if ((n.quantity || 0) > 0) {
          nonSellableSkipped += n.quantity;
          console.log(
            `[lot-breakdown] ${sku}: skipping ${n.quantity}u of lot ${lot.name} in NON-SELLABLE bin ${n.location?.name ?? '?'} (never shipped to FBA)`
          );
        }
        continue;
      }
      // Skip DTC pick bins — FBA plans against bulk stock only (see docblock).
      // OVERRIDE (opts.includePickable): deliberate operator decision to raid
      // DTC pick bins, e.g. a slow-moving SKU whose whole position is going to
      // Amazon anyway. Never default this on.
      if (n?.location?.pickable === true && !opts.includePickable) {
        if ((n.quantity || 0) > 0) {
          pickableSkipped += n.quantity;
          console.log(
            `[lot-breakdown] ${sku}: skipping ${n.quantity}u of lot ${lot.name} in pickable DTC bin ${n.location?.name ?? '?'}`
          );
        }
        continue;
      }
      if (n?.location?.pickable === true && opts.includePickable && (n.quantity || 0) > 0) {
        console.log(
          `[lot-breakdown] ${sku}: INCLUDING ${n.quantity}u of lot ${lot.name} from pickable DTC bin ${n.location?.name ?? '?'} (includePickable override)`
        );
      }
      const cur = byLot.get(lot.name);
      if (cur) {
        cur.availableQty += n.quantity || 0;
      } else {
        byLot.set(lot.name, {
          name: lot.name,
          expiresAt: lot.expires_at,
          availableQty: n.quantity || 0,
        });
      }
    }
  }
  if (pickableSkipped > 0) {
    console.log(`[lot-breakdown] ${sku}: excluded ${pickableSkipped} units total in pickable DTC bins from FBA lot math`);
  }
  if (nonSellableSkipped > 0) {
    console.log(`[lot-breakdown] ${sku}: excluded ${nonSellableSkipped} units total in NON-SELLABLE bins (returns/quarantine/damaged) from FBA lot math`);
  }
  return Array.from(byLot.values());
}

/**
 * Get ShipHero access token from Supabase warehouse record.
 */
export async function getShipHeroToken(
  supabaseUrl: string,
  supabaseKey: string,
  warehouseId: string
): Promise<string> {
  const response = await fetch(
    `${supabaseUrl}/rest/v1/warehouses?id=eq.${warehouseId}&select=api_credentials`,
    {
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`,
      },
    }
  );

  const data: any = await response.json();
  if (!data?.[0]?.api_credentials?.accessToken) {
    throw new Error('Failed to get ShipHero token from Supabase');
  }
  return data[0].api_credentials.accessToken;
}
