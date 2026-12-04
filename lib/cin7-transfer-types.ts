/**
 * Types for the CIN7 → ShipHero transfer sync pipeline.
 * Isolated here so clean-logistics' other modules don't take a dep on them.
 */

export interface ShipHeroCredentials {
  accessToken: string;
  refreshToken?: string;
  warehouseId?: string;
}

export interface CIN7TransferOrderLine {
  lineId: string;
  productId?: string | null;
  sku: string;
  name: string;
  quantity: number;
  /**
   * Lot (CIN7 `BatchSN`) the office allocated on this line, when it has one.
   * The FBA pipeline labels EXACTLY this lot — see lib/transfer-lots.ts.
   */
  lot?: string | null;
  /** Lot expiry as written on the CIN7 line (YYYY-MM-DD), when present. */
  lotExpiry?: string | null;
  receivedQuantity?: number;
  unitCost?: number;
  notes?: string | null;
  raw?: any;
}

export interface CIN7TransferOrder {
  id: string;
  taskId?: string | null;
  transferNumber: string;
  status: string;
  sourceName?: string | null;
  sourceId?: string | null;
  destinationName?: string | null;
  destinationId?: string | null;
  transferDate?: string | null;
  lastModified?: string | null;
  notes?: string | null;
  reference?: string | null;
  lines: CIN7TransferOrderLine[];
  raw?: any;
}

export interface ShipHeroOrderAddressInput {
  first_name: string;
  last_name: string;
  company?: string;
  address1: string;
  address2?: string;
  city: string;
  state: string;
  zip: string;
  country?: string;
  email?: string;
  phone?: string;
}

export interface ShipHeroOrderLineItemInput {
  sku: string;
  quantity: number;
  name?: string;
  note?: string;
  /** CIN7 lot for this line. Persisted on the bridge row; NOT sent to ShipHero. */
  lot?: string;
  lotExpiry?: string;
}

export interface ShipHeroTransferOrderInput {
  externalOrderId: string;
  orderNumber: string;
  customerAccountId?: string | null;
  profile?: 'normal' | 'internal';
  partnerLineItems: ShipHeroOrderLineItemInput[];
  shippingAddress: ShipHeroOrderAddressInput;
  tags?: string[];
  notes?: string;
  source?: string;
  reference?: string | null;
  /**
   * CIN7 destination name (e.g. "Amazon FBA Warehouse"). Carried through so the
   * ShipHero order builder can tell an FBA-bound transfer from a regular one and
   * route it to `wholesale_order_create`. Before this existed the builder had to
   * guess from shippingAddress.company (always our own legal entity) and missed
   * every time — see the 2026-09-22 Wholesale-flag incident.
   */
  cin7Destination?: string | null;
  rawTransfer?: any;
}

export interface ShipHeroOrderCreateResult {
  created: boolean;
  existingOrderId: string | null;
  orderId: string;
  orderNumber: string;
}

export interface CIN7TransferSyncOptions {
  modifiedSince?: string;
  status?: string;
  limit?: number;
  maxPages?: number;
  allowedStatuses?: string[];
  lasVegasAliases?: string[];
  shipHeroWarehouseId?: string;
}

export interface CIN7TransferSyncResult {
  success: boolean;
  fetched: number;
  filteredLasVegas: number;
  eligible: number;
  created: number;
  skipped: number;
  errors: string[];
  shipHeroWarehouse: {
    id: string;
    name: string;
  } | null;
  duration_ms: number;
  modifiedSince: string | null;
  /** HTTP requests this run sent to CIN7 (list pages + detail, retries included). */
  cin7_calls: number;
  /** How many of those came back rate-limited (429 or limit-text 200). */
  cin7_rate_limited: number;
  /** Total time spent waiting on CIN7 Retry-After this run. */
  cin7_wait_ms: number;
  /** True if CIN7 rate limiting stopped this run's CIN7 work early. */
  cin7_deferred: boolean;
  /** Which transfers wait for the floor's lot selection before labels ('all' | 'kits' | 'off'). */
  floor_lot_selection_mode?: string;
}

export interface ShipHeroTransferSyncSummary {
  shipHeroWarehouse: {
    id: string;
    name: string;
    credentials: ShipHeroCredentials;
  } | null;
}
