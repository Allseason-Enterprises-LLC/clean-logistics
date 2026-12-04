import { SupabaseClient } from '@supabase/supabase-js';
import {
  CIN7TransferOrder,
  CIN7TransferOrderLine,
  CIN7TransferSyncOptions,
  CIN7TransferSyncResult,
  ShipHeroTransferOrderInput,
  ShipHeroTransferSyncSummary,
} from './cin7-transfer-types';
import { createShipHeroOrderFromCIN7Transfer } from './shiphero-orders';
import { fireFbaAutoSubmit, isFbaDestination, type FbaHandoffInput } from './cin7-fba-handoff';
import { readCin7LineLot, readCin7LineExpiry, toLotItems } from './transfer-lots';
import { applyKitWorkOrderGate, buildWorkOrdersDigestNotice, type WorkOrderState } from './kit-work-order-gate';
import { useFloorSelection, markFloorSelectionRow, parkForLotConfirmation, floorLotMode } from './floor-lot-confirm';
import { applyPreflightGate } from './fba-preflight-gate';
import { gatherPreflightFacts, hasPriorFbaShipmentRow } from './fba-preflight-facts';
import { autoResolveAmazonSku } from './amazon-auto-map';
import { sendTelegram } from './fba-post-process';
import { resolveKitProductIdentity } from './kit-product-identity';
import { attachKitBarcode } from './kit-barcode-attach';
import { lookupSkuMapping } from './fba-orchestrator';
import { createShipHeroPurchaseOrder } from './shiphero-inbound';
import { buildShipHeroOrderNumber } from './order-naming';
import { buildTikTokShipTo, tiktokFcCode, type Cin7Location } from './tiktok-ship-to';

const CIN7_BASE_URL = 'https://inventory.dearsystems.com/ExternalApi/v2';

/**
 * FBA handoff pacing (added 2026-09-21 after the SP-API batch-stall incident).
 *
 * `fireFbaAutoSubmit` blocks up to 30s per handoff before disconnecting, and the
 * sync cron function has `maxDuration: 300`. So we cannot simply await an
 * unbounded queue — 19 handoffs × ~30s would be ~570s and the function would be
 * killed mid-drain.
 *
 * Instead: space the starts, and stop draining when the time budget is spent.
 * Anything left over is NOT lost — the reconciler (every 15 min) re-fires
 * transfers that still have no `fba_shipments` row, and it now lands on a quota
 * that isn't saturated. Slower but complete beats fast and half-built.
 */
const FBA_HANDOFF_STAGGER_MS = 8_000;
const FBA_HANDOFF_DRAIN_BUDGET_MS = 230_000;
/**
 * Run-relative limits (2026-10-19, CIN7 429 retry). A CIN7 rate-limit wait is
 * 60–65s, so the CIN7 phase can now take minutes. Two consequences:
 *  - CIN7 waits are only taken if they end within CIN7_PHASE_BUDGET_MS of run
 *    start; otherwise the call is deferred (transfer skipped, nothing written).
 *  - The handoff drain may not START a handoff after RUN_HANDOFF_CUTOFF_MS from
 *    run start (each blocks ≤30s; 255+30+slack < 300 maxDuration). Leftovers go
 *    to the reconciler, exactly like a spent drain budget.
 */
export const CIN7_PHASE_BUDGET_MS = 170_000;
const RUN_HANDOFF_CUTOFF_MS = 255_000;
const CIN7_ACCOUNT_ID = process.env.CIN7_ACCOUNT_ID!;
const CIN7_API_KEY = process.env.CIN7_API_KEY!;

/**
 * Assumptions centralized here because CIN7 Core / DEAR transfer-order docs
 * are inconsistent across tenants and older docs.
 *
 * Current implementation assumptions:
 * - Transfer list endpoint is GET /stockTransferList with standard DEAR v2 auth headers.
 * - Response may be wrapped in one of several list keys depending on tenant/version.
 * - Incremental sync can use ModifiedSince when available.
 * - Destination/source warehouse names may arrive under multiple field names.
 * - Line items may arrive under Lines / OrderLines / TransferOrderLines.
 *
 * If CIN7 returns a shape outside these assumptions, we fail loudly with a payload
 * snippet so Atlas/TARS can adjust mapping quickly.
 */
export const CIN7_TRANSFER_ASSUMPTIONS = {
  endpoint: '/stockTransferList',
  defaultPageSize: 100,
  lasVegasAliases: [
    'las vegas',
    'las vegas warehouse',
    'ase warehouse - vegas',
    'ase warehouse vegas',
    'vegas',
    'lv',
    'lv warehouse',
  ],
  defaultEligibleStatuses: [
    'AUTHORISED',
    'AUTHORIZED',
    'ORDERED',
    'PICKING',
    'PACKED',
    'IN TRANSIT',
    'NOT RECEIVED',
  ],
  listKeys: [
    'StockTransferList',
    'StockTransfers',
    'SaleTransferList',
    'TransferList',
    'Transfers',
    'TransferOrderList',
    'TransferOrders',
  ],
  lineKeys: ['Lines', 'OrderLines', 'TransferOrderLines', 'Products', 'Items'],
} as const;

type CIN7TransferListResponse = Record<string, any> & {
  Total?: number;
  Page?: number;
};

function assertCin7Credentials() {
  if (!CIN7_ACCOUNT_ID || !CIN7_API_KEY) {
    throw new Error('CIN7_ACCOUNT_ID and CIN7_API_KEY must be set in environment');
  }
}

/**
 * CIN7 rate limit (2026-10-19). The CIN7 key is ACCOUNT-WIDE: 60 calls / 60s
 * shared by this repo's crons, checkoutchamp-cin7-sync (*\/5), brandmind-api,
 * and V100-1 scripts. Bursts happen whenever those coincide. CIN7 signals the
 * limit two ways: HTTP 429, or (seen in the wild) HTTP 200 whose body is the
 * text "... calls per 60 seconds API limit". Both are treated as 429.
 *
 * On a rate limit we wait Retry-After (CIN7 sends "60 Seconds"; default 60,
 * cap 65) and retry up to CIN7_RATE_LIMIT_MAX_RETRIES times, then throw a
 * Cin7RateLimitError. 401/403/5xx/other errors are NOT retried (unchanged).
 *
 * A wait is only taken if it ends before the caller's `deadline` (epoch ms).
 * If it would not, we throw immediately instead — the caller stops calling
 * CIN7 for the rest of the run and leaves the work for the next tick, rather
 * than being killed by Vercel maxDuration mid-run.
 */
export const CIN7_RATE_LIMIT_MAX_RETRIES = 2;
export const CIN7_RETRY_AFTER_DEFAULT_S = 60;
export const CIN7_RETRY_AFTER_CAP_S = 65;
const CIN7_RATE_LIMIT_BODY = /calls per 60 seconds API limit/i;

export class Cin7RateLimitError extends Error {
  readonly rateLimited = true;
  constructor(message: string, readonly attempts: number, readonly deferred: boolean) {
    super(message);
    this.name = 'Cin7RateLimitError';
  }
}

export function isCin7RateLimitError(err: unknown): err is Cin7RateLimitError {
  return !!err && (err as any).rateLimited === true;
}

/** "60 Seconds" → 60; missing/garbage → 60; capped at 65. */
export function parseCin7RetryAfterSeconds(header: string | null | undefined): number {
  const m = /^\s*(\d+)/.exec(header || '');
  const n = m ? Number(m[1]) : CIN7_RETRY_AFTER_DEFAULT_S;
  return Math.min(Number.isFinite(n) && n > 0 ? n : CIN7_RETRY_AFTER_DEFAULT_S, CIN7_RETRY_AFTER_CAP_S);
}

/**
 * A 200 body that is really CIN7's rate-limit message: plain text, or a DEAR
 * error envelope ({Exception|Message|ErrorCode} / array of them) carrying the
 * phrase. A real transfer payload whose free-text Note happens to contain the
 * phrase is NOT a rate limit.
 */
export function isCin7RateLimitBody(bodyText: string): boolean {
  if (!CIN7_RATE_LIMIT_BODY.test(bodyText)) return false;
  let parsed: any;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return true; // plain text
  }
  if (typeof parsed === 'string') return true;
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  return entries.some(
    (e) =>
      e && typeof e === 'object' &&
      ['Exception', 'Message', 'message', 'error', 'Error'].some(
        (k) => typeof e[k] === 'string' && CIN7_RATE_LIMIT_BODY.test(e[k])
      )
  );
}

// Process-wide CIN7 HTTP call meter (every request to dearsystems, retries
// included). The sync reports its own per-run meter as `cin7_calls`.
const cin7Meter = { calls: 0, rateLimited: 0, waitedMs: 0 };
export function readCin7Meter() {
  return { ...cin7Meter };
}

let cin7Sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Tests only: replace the wait so retry tests don't sleep 60s. */
export function __setCin7SleepForTests(fn: (ms: number) => Promise<void>) {
  cin7Sleep = fn;
}

export interface Cin7CallMeter {
  calls: number;
  rateLimited: number;
  waitedMs: number;
}
export const newCin7Meter = (): Cin7CallMeter => ({ calls: 0, rateLimited: 0, waitedMs: 0 });

export interface Cin7RequestOptions {
  /** Epoch ms. A rate-limit wait that would end after this is not taken. */
  deadline?: number;
  /** Override retry count (0 = never retry on 429). */
  maxRetries?: number;
  /** Per-run meter (a warm instance may serve overlapping runs, so the
   *  process-wide meter alone can't attribute calls to one run). */
  meter?: Cin7CallMeter;
}

export async function executeCIN7Request<T>(
  endpoint: string,
  params: Record<string, string> = {},
  opts: Cin7RequestOptions = {}
): Promise<T> {
  assertCin7Credentials();

  const url = new URL(`${CIN7_BASE_URL}${endpoint}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.append(key, String(value));
    }
  });

  const maxRetries = opts.maxRetries ?? CIN7_RATE_LIMIT_MAX_RETRIES;
  for (let attempt = 1; ; attempt++) {
    cin7Meter.calls++;
    if (opts.meter) opts.meter.calls++;
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'api-auth-accountid': CIN7_ACCOUNT_ID,
        'api-auth-applicationkey': CIN7_API_KEY,
        'Content-Type': 'application/json',
      },
    });

    const bodyText = await response.text();
    const rateLimited = response.status === 429 || (response.ok && isCin7RateLimitBody(bodyText));

    if (rateLimited) {
      cin7Meter.rateLimited++;
      if (opts.meter) opts.meter.rateLimited++;
      const waitS = parseCin7RetryAfterSeconds(response.headers.get('retry-after'));
      const summary = `CIN7 transfer API error: 429 (rate limited) on ${endpoint} - ${bodyText.slice(0, 200)}`;
      if (attempt > maxRetries) {
        throw new Cin7RateLimitError(`${summary} [gave up after ${attempt} calls]`, attempt, false);
      }
      if (opts.deadline !== undefined && Date.now() + waitS * 1000 > opts.deadline) {
        throw new Cin7RateLimitError(
          `${summary} [deferred to next tick: a ${waitS}s wait would overrun this run's time budget]`,
          attempt,
          true
        );
      }
      console.warn(`[CIN7 Transfer] 429 on ${endpoint} (call ${attempt}) — waiting ${waitS}s (Retry-After) then retrying`);
      cin7Meter.waitedMs += waitS * 1000;
      if (opts.meter) opts.meter.waitedMs += waitS * 1000;
      await cin7Sleep(waitS * 1000);
      continue;
    }

    if (!response.ok) {
      throw new Error(`CIN7 transfer API error: ${response.status} - ${bodyText}`);
    }

    return JSON.parse(bodyText) as T;
  }
}

/**
 * CIN7 v2 is inconsistent about casing, so detail fetch can try up to four
 * paths. The path that last worked is remembered for the life of the process
 * and tried first, so a warm run spends one call per transfer, not up to four.
 */
export const CIN7_DETAIL_ENDPOINTS = [
  '/stockTransfer',
  '/StockTransfer',
  '/stockTransferOrder',
  '/StockTransferOrder',
] as const;
let workingDetailEndpoint: string | null = null;
/** Tests only. */
export function __resetCin7DetailPathCache() {
  workingDetailEndpoint = null;
}

/**
 * Fetch a single stock transfer's full detail (including line items / products)
 * via GET /StockTransfer?TaskID=xxx
 */
export async function fetchCIN7TransferDetail(
  taskId: string,
  opts: Cin7RequestOptions = {}
): Promise<Record<string, any>> {
  console.log(`[CIN7 Transfer] Fetching detail for TaskID ${taskId}`);

  const endpointsToTry = workingDetailEndpoint
    ? [workingDetailEndpoint, ...CIN7_DETAIL_ENDPOINTS.filter((e) => e !== workingDetailEndpoint)]
    : [...CIN7_DETAIL_ENDPOINTS];

  let lastError: Error | null = null;
  for (const endpoint of endpointsToTry) {
    try {
      const response = await executeCIN7Request<Record<string, any>>(endpoint, { TaskID: taskId }, opts);
      // If we got a valid object back (not HTML), return it
      if (response && typeof response === 'object') {
        console.log(`[CIN7 Transfer] Detail fetch succeeded via ${endpoint}`);
        workingDetailEndpoint = endpoint;
        return response;
      }
    } catch (err) {
      // A rate limit is account-wide: another casing would only burn more of
      // the shared quota. Stop here.
      if (isCin7RateLimitError(err)) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      console.log(`[CIN7 Transfer] Detail fetch failed via ${endpoint}: ${lastError.message}`);
      // Try next endpoint
    }
  }

  throw lastError || new Error(`All detail endpoints failed for TaskID ${taskId}`);
}

/**
 * Extract line items from a transfer detail response.
 * The detail endpoint returns product/line data under various possible keys.
 */
export function extractDetailLines(detail: Record<string, any>, transferRef: string): CIN7TransferOrderLine[] {
  // Try multiple possible keys for the line items array
  const lineKeys = ['Lines', 'OrderLines', 'TransferOrderLines', 'Products', 'Items', 'Line'];
  let rawLines: any[] | null = null;
  for (const key of lineKeys) {
    if (Array.isArray(detail[key]) && detail[key].length > 0) {
      rawLines = detail[key];
      break;
    }
  }

  // Also check inside nested Order/Transfer objects
  if (!rawLines || rawLines.length === 0) {
    for (const outerKey of ['Order', 'Transfer', 'StockTransfer']) {
      if (detail[outerKey] && typeof detail[outerKey] === 'object') {
        for (const key of lineKeys) {
          if (Array.isArray(detail[outerKey][key]) && detail[outerKey][key].length > 0) {
            rawLines = detail[outerKey][key];
            break;
          }
        }
        if (rawLines) break;
      }
    }
  }

  if (!rawLines || rawLines.length === 0) {
    console.warn(`[CIN7 Transfer] No line items found in detail for ${transferRef}. Keys: ${Object.keys(detail).join(', ')}`);
    return [];
  }

  console.log(`[CIN7 Transfer] Found ${rawLines.length} line items in detail for ${transferRef}`);

  return rawLines.map((line: Record<string, any>, index: number) => {
    const sku = pickFirstString(line, ['SKU', 'Sku', 'ProductSKU', 'ProductCode', 'ItemCode']);
    const name = pickFirstString(line, ['Name', 'ProductName', 'Description']);
    const quantity = coerceNumber(line.Quantity ?? line.TransferQuantity ?? line.Qty ?? line.OrderQty ?? line.TransferQty);

    if (!sku) {
      console.warn(`[CIN7 Transfer] Detail line ${index + 1} for ${transferRef} missing SKU, skipping`);
      return null;
    }
    if (!quantity || quantity <= 0) {
      console.warn(`[CIN7 Transfer] Detail line ${index + 1} for ${transferRef} invalid qty for ${sku}, skipping`);
      return null;
    }

    return {
      lineId: pickFirstString(line, ['ID', 'LineID']) || `${transferRef}:${index + 1}`,
      productId: pickFirstString(line, ['ProductID', 'ItemID', 'ProductCode']),
      sku,
      name: name || sku,
      quantity,
      receivedQuantity: coerceNumber(line.ReceivedQuantity ?? line.ReceivedQty ?? line.QuantityReceived),
      unitCost: coerceNumber(line.Price ?? line.UnitCost ?? line.Cost ?? line.AverageCost, 0),
      notes: pickFirstString(line, ['Comment', 'Notes', 'Note']),
      lot: readCin7LineLot(line),
      lotExpiry: readCin7LineExpiry(line),
      raw: line,
    };
  }).filter(Boolean) as CIN7TransferOrderLine[];
}

function normalizeString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeStatus(value: unknown): string {
  return normalizeString(value)?.toUpperCase() || 'UNKNOWN';
}

function normalizeLocationName(value: unknown): string {
  return normalizeString(value)?.toLowerCase() || '';
}

function coerceNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function pickFirstString(source: Record<string, any>, keys: string[]): string | null {
  for (const key of keys) {
    const value = normalizeString(source[key]);
    if (value) return value;
  }
  return null;
}

function extractTransferList(payload: CIN7TransferListResponse): any[] {
  for (const key of CIN7_TRANSFER_ASSUMPTIONS.listKeys) {
    if (Array.isArray(payload[key])) {
      return payload[key];
    }
  }

  if (Array.isArray((payload as any).data)) return (payload as any).data;
  if (Array.isArray(payload)) return payload as any[];

  throw new Error(
    `[CIN7 Transfer] Unsupported transfer list response shape. Expected one of ${CIN7_TRANSFER_ASSUMPTIONS.listKeys.join(', ')}. Payload keys: ${Object.keys(payload).join(', ')}`
  );
}

function extractTransferLines(raw: Record<string, any>, transferRef: string): CIN7TransferOrderLine[] {
  let rawLines: any[] | null = null;
  for (const key of CIN7_TRANSFER_ASSUMPTIONS.lineKeys) {
    if (Array.isArray(raw[key])) {
      rawLines = raw[key];
      break;
    }
  }

  if (!rawLines || rawLines.length === 0) {
    // StockTransferList endpoint does not include line items — return empty array
    // Line items can be fetched separately via /StockTransfer?TaskID=xxx if needed
    console.log(`[CIN7 Transfer] Transfer ${transferRef} has no line items in list response (expected for StockTransferList endpoint)`);
    return [];
  }

  return rawLines.map((line: Record<string, any>, index: number) => {
    const sku = pickFirstString(line, ['SKU', 'Sku', 'ProductSKU', 'ProductCode', 'ItemCode']);
    const name = pickFirstString(line, ['Name', 'ProductName', 'Description']);
    const quantity = coerceNumber(line.Quantity ?? line.TransferQuantity ?? line.Qty ?? line.OrderQty ?? line.TransferQty);

    if (!sku) {
      console.warn(`[CIN7 Transfer] Transfer ${transferRef} line ${index + 1} missing SKU, skipping`);
      return null;
    }

    if (!quantity || quantity <= 0) {
      console.warn(`[CIN7 Transfer] Transfer ${transferRef} line ${index + 1} has invalid quantity for SKU ${sku}, skipping`);
      return null;
    }

    return {
      lineId: pickFirstString(line, ['ID', 'LineID']) || `${transferRef}:${index + 1}`,
      productId: pickFirstString(line, ['ProductID', 'ItemID']),
      sku,
      name: name || sku,
      quantity,
      receivedQuantity: coerceNumber(line.ReceivedQuantity ?? line.ReceivedQty ?? line.QuantityReceived),
      unitCost: coerceNumber(line.Price ?? line.UnitCost ?? line.Cost, 0),
      notes: pickFirstString(line, ['Comment', 'Notes', 'Note']),
      lot: readCin7LineLot(line),
      lotExpiry: readCin7LineExpiry(line),
      raw: line,
    };
  }).filter(Boolean) as CIN7TransferOrderLine[];
}

function mapRawTransfer(raw: Record<string, any>): CIN7TransferOrder {
  const id = pickFirstString(raw, ['TaskID', 'ID', 'TransferID']);
  const transferNumber = pickFirstString(raw, ['Number', 'TransferNumber', 'StockTransferNumber', 'OrderNumber', 'DocumentNumber']);

  if (!id && !transferNumber) {
    throw new Error(`[CIN7 Transfer] Transfer record missing both ID and transfer number. Raw keys: ${Object.keys(raw).join(', ')}`);
  }

  const ref = transferNumber || id!;
  const destinationName = pickFirstString(raw, [
    'ToLocation',
    'Destination',
    'DestinationLocation',
    'DestinationLocationName',
    'ToWarehouse',
    'LocationTo',
    'WarehouseTo',
  ]);

  const sourceName = pickFirstString(raw, [
    'FromLocation',
    'Source',
    'SourceLocation',
    'SourceLocationName',
    'FromWarehouse',
    'LocationFrom',
    'WarehouseFrom',
  ]);

  if (!destinationName) {
    console.warn(`[CIN7 Transfer] Transfer ${ref} missing destination warehouse/location. Raw keys: ${Object.keys(raw).join(', ')}`);
  }

  return {
    id: id || ref,
    taskId: pickFirstString(raw, ['TaskID', 'ID']),
    transferNumber: ref,
    status: normalizeStatus(raw.Status),
    sourceName,
    sourceId: pickFirstString(raw, ['SourceID', 'SourceLocationID', 'FromLocationID', 'FromWarehouseID']),
    destinationName,
    destinationId: pickFirstString(raw, ['DestinationID', 'DestinationLocationID', 'ToLocationID', 'ToWarehouseID']),
    transferDate: pickFirstString(raw, ['DepartureDate', 'TransferDate', 'Date', 'Created', 'CreatedDate']),
    lastModified: pickFirstString(raw, ['LastModifiedOn', 'Modified', 'ModifiedOn', 'Updated']),
    notes: pickFirstString(raw, ['Note', 'Notes', 'Comment']),
    reference: pickFirstString(raw, ['Reference', 'CustomerReference', 'ExternalReference']),
    lines: extractTransferLines(raw, ref),
    raw,
  };
}

export async function fetchCIN7TransferOrdersPage(
  page = 1,
  options: Pick<CIN7TransferSyncOptions, 'modifiedSince' | 'limit' | 'status'> = {},
  reqOpts: Cin7RequestOptions = {}
): Promise<CIN7TransferOrder[]> {
  const params: Record<string, string> = {
    Page: String(page),
    Limit: String(options.limit || CIN7_TRANSFER_ASSUMPTIONS.defaultPageSize),
  };

  if (options.modifiedSince) params.ModifiedSince = options.modifiedSince;
  if (options.status) params.Status = options.status;

  console.log('[CIN7 Transfer] Fetching page', page, params);

  const response = await executeCIN7Request<CIN7TransferListResponse>(
    CIN7_TRANSFER_ASSUMPTIONS.endpoint,
    params,
    reqOpts
  );

  const rawTransfers = extractTransferList(response);
  return rawTransfers.map((raw) => mapRawTransfer(raw));
}

export async function fetchCIN7TransferOrders(
  options: Pick<CIN7TransferSyncOptions, 'modifiedSince' | 'limit' | 'status' | 'maxPages'> = {},
  reqOpts: Cin7RequestOptions = {}
): Promise<CIN7TransferOrder[]> {
  const pageSize = options.limit || CIN7_TRANSFER_ASSUMPTIONS.defaultPageSize;
  const maxPages = options.maxPages || 20;
  const transfers: CIN7TransferOrder[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const pageResults = await fetchCIN7TransferOrdersPage(page, {
      modifiedSince: options.modifiedSince,
      limit: pageSize,
      status: options.status,
    }, reqOpts);

    transfers.push(...pageResults);

    if (pageResults.length < pageSize) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  return transfers;
}

export function isLasVegasTransfer(
  transfer: Pick<CIN7TransferOrder, 'destinationName' | 'sourceName'>,
  aliases: string[] = [...CIN7_TRANSFER_ASSUMPTIONS.lasVegasAliases]
): boolean {
  // Match on either source OR destination containing Vegas
  // Real data shows transfers go FROM ASE Warehouse - Vegas TO Amazon FBA Warehouse
  const destination = normalizeLocationName(transfer.destinationName);
  const source = normalizeLocationName(transfer.sourceName);
  return aliases.some((alias) => {
    const lower = alias.toLowerCase();
    return destination.includes(lower) || source.includes(lower);
  });
}

// Keep backward compat alias
export const isLasVegasTransferDestination = isLasVegasTransfer;

/**
 * Returns true when a CIN7 transfer is an INBOUND to the Las Vegas warehouse
 * (i.e. manufacturer/3PL → LV). These should become ShipHero Purchase Orders,
 * not outbound Orders.
 *
 * Inbound = destination is Vegas AND source is NOT Amazon/FBA.
 * Outbound = destination is Amazon/FBA (handled by FBA pipeline).
 */
export function isInboundToLasVegas(
  transfer: Pick<CIN7TransferOrder, 'destinationName' | 'sourceName'>,
  lasVegasAliases: readonly string[] = CIN7_TRANSFER_ASSUMPTIONS.lasVegasAliases,
): boolean {
  const destination = normalizeLocationName(transfer.destinationName);
  const isDestinationLV = lasVegasAliases.some((alias) => destination.includes(alias.toLowerCase()));
  const isFBA = isFbaDestination(transfer.destinationName);
  return isDestinationLV && !isFBA;
}

function isEligibleTransferStatus(status: string, allowedStatuses: string[]): boolean {
  return allowedStatuses.includes(normalizeStatus(status));
}

function buildShipHeroTransferOrderInput(transfer: CIN7TransferOrder, shipTo?: ShipHeroTransferOrderInput['shippingAddress']): ShipHeroTransferOrderInput {
  const externalOrderId = `cin7-transfer:${transfer.id}`;
  // Descriptive, warehouse-facing order number: AMZ_CN-CAP-SAFFRON-60CT_TR-00477.
  // Derived from destination + line items; CIN7 `Reference` overrides it.
  // See lib/order-naming.ts for why the TR suffix is mandatory.
  const orderNumber = buildShipHeroOrderNumber({
    transferNumber: transfer.transferNumber,
    destinationName: transfer.destinationName,
    skus: (transfer.lines || []).map((l) => l.sku),
    reference: transfer.reference,
  });
  // Floor-facing: facts only, no instructions. "for Amazon kitting" sat here
  // from the first commit (2026-05-07) and the floor read it as a directive on
  // TR-00539 (a single). Anything that must be built or labelled is already a
  // ShipHero work order by the time this order exists — the note has nothing
  // to add (Weston, 2026-10-08).
  const notes = [
    tiktokFcCode(transfer.destinationName) ? 'CIN7 transfer order → TikTok FBT.' : 'CIN7 transfer order → Amazon FBA.',
    `Transfer #: ${transfer.transferNumber}`,
    transfer.sourceName ? `Source: ${transfer.sourceName}` : null,
    transfer.destinationName ? `Destination: ${transfer.destinationName}` : null,
    transfer.reference ? `Reference: ${transfer.reference}` : null,
    transfer.notes || null,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    externalOrderId,
    orderNumber,
    customerAccountId: null,
    profile: 'normal',
    // lot/lotExpiry are kept on the bridge row (request_payload) so the
    // reconciler and coverage check know which lots the office wrote. They are
    // NOT sent to ShipHero (lib/shiphero-orders.ts maps sku/qty only).
    partnerLineItems: transfer.lines.map((line) => ({
      sku: line.sku,
      quantity: line.quantity,
      name: line.name,
      note: line.notes || undefined,
      ...(line.lot ? { lot: line.lot } : {}),
      ...(line.lotExpiry ? { lotExpiry: line.lotExpiry } : {}),
    })),
    // TikTok FC transfers ship to the FC (Ryan 2026-11-30: the warehouse typed this by hand per order).
    shippingAddress: shipTo ?? {
      first_name: 'ASE',
      last_name: 'Warehouse',
      company: 'Allseason Enterprises LLC',
      address1: '6425 S Jones Blvd',
      address2: 'Suite 101',
      city: 'Las Vegas',
      state: 'NV',
      country: 'US',
      zip: '89118',
    },
    tags: ['cin7-transfer', 'amazon-kit', 'las-vegas'],
    notes,
    source: 'cin7-transfer-sync',
    reference: transfer.transferNumber,
    // Drives the wholesale-vs-normal routing in lib/shiphero-orders.ts. The
    // shippingAddress above is OUR OWN warehouse (Allseason Enterprises LLC),
    // so it can never identify an FBA-bound transfer — the destination can.
    cin7Destination: transfer.destinationName ?? null,
    rawTransfer: transfer.raw,
  };
}

export async function resolveShipHeroLasVegasWarehouse(
  supabase: SupabaseClient,
  explicitWarehouseId?: string
): Promise<ShipHeroTransferSyncSummary['shipHeroWarehouse']> {
  if (explicitWarehouseId) {
    const { data, error } = await supabase
      .from('warehouses')
      .select('id, name, provider, api_credentials')
      .eq('id', explicitWarehouseId)
      .eq('provider', 'shiphero')
      .single();

    if (error || !data) {
      throw new Error(`ShipHero warehouse ${explicitWarehouseId} not found: ${error?.message || 'missing row'}`);
    }

    return {
      id: data.id,
      name: data.name,
      credentials: data.api_credentials,
    };
  }

  const { data: warehouses, error } = await supabase
    .from('warehouses')
    .select('id, name, provider, api_credentials, sync_enabled, is_active')
    .eq('provider', 'shiphero');

  if (error) {
    throw new Error(`Failed to fetch ShipHero warehouses: ${error.message}`);
  }

  // Prefer the Clean Nutra (Las Vegas) warehouse by exact ID to avoid picking ClearShip
  const CLEAN_NUTRA_LV_WAREHOUSE_ID = '22e17170-af72-4bf8-b77c-d73c86b06765';
  const match = (warehouses || []).find((w: any) => w.id === CLEAN_NUTRA_LV_WAREHOUSE_ID)
    || (warehouses || []).find((warehouse: any) => {
      const haystack = `${warehouse.name || ''} ${JSON.stringify(warehouse.api_credentials || {})}`.toLowerCase();
      return haystack.includes('las vegas') || haystack.includes('vegas') || haystack.includes('lv');
    });

  if (!match) {
    throw new Error('Could not resolve Las Vegas ShipHero warehouse from warehouses table. Pass shipHeroWarehouseId explicitly or configure a Las Vegas ShipHero warehouse record.');
  }

  return {
    id: match.id,
    name: match.name,
    credentials: match.api_credentials,
  };
}

export async function syncCIN7LasVegasTransferOrders(
  supabase: SupabaseClient,
  options: CIN7TransferSyncOptions = {}
): Promise<CIN7TransferSyncResult> {
  const startedAt = Date.now();
  const errors: string[] = [];
  let fetched = 0;
  let filteredLasVegas = 0;
  let eligible = 0;
  let created = 0;
  let skipped = 0;
  let workOrdersCreated = 0;
  // Kit-gate notices are collected here and posted ONCE after the loop, so N
  // work orders from one sync run become one consolidated message (Weston
  // 2026-09-27). Fail-open: a Telegram failure never affects the rows.
  const pendingWorkOrderNotices: Array<{ state: WorkOrderState; transferNumber: string }> = [];
  // FBA handoffs are collected here and drained after the transfer loop so we
  // don't stampede the Amazon SP-API quota (2026-09-21 incident — see the
  // drain block below).
  const pendingFbaHandoffs: FbaHandoffInput[] = [];
  // Every CIN7 HTTP call this run makes (list pages + detail, retries
  // included) is counted here and reported as `cin7_calls`. Rate-limit waits
  // are only taken if they end inside the CIN7 phase budget.
  const cin7: Cin7RequestOptions = { meter: newCin7Meter(), deadline: startedAt + CIN7_PHASE_BUDGET_MS };
  // Set when CIN7 rate-limits us past the retries/budget: the rest of this run
  // makes NO more CIN7 calls (the key is shared account-wide; hammering it only
  // hurts the other integrations). Untouched transfers are listed in errors.
  let cin7RateLimited: string | null = null;
  // CIN7 locations (FC addresses), fetched at most once per run and only when a TikTok order is created.
  let cin7Locations: Cin7Location[] | null = null;
  const cin7Stats = () => ({
    cin7_calls: cin7.meter!.calls,
    cin7_rate_limited: cin7.meter!.rateLimited,
    cin7_wait_ms: cin7.meter!.waitedMs,
    cin7_deferred: cin7RateLimited !== null,
  });

  try {
    const allowedStatuses = (options.allowedStatuses || [...CIN7_TRANSFER_ASSUMPTIONS.defaultEligibleStatuses]).map((s) => normalizeStatus(s));
    const shipHeroWarehouse = await resolveShipHeroLasVegasWarehouse(supabase, options.shipHeroWarehouseId);
    if (!shipHeroWarehouse) {
      throw new Error('Failed to resolve ShipHero Las Vegas warehouse');
    }

    const transfers = await fetchCIN7TransferOrders({
      modifiedSince: options.modifiedSince,
      limit: options.limit,
      maxPages: options.maxPages,
      status: options.status,
    }, cin7);

    fetched = transfers.length;

    const lasVegasTransfers = transfers.filter((transfer) =>
      isLasVegasTransferDestination(transfer, options.lasVegasAliases || [...CIN7_TRANSFER_ASSUMPTIONS.lasVegasAliases])
    );
    filteredLasVegas = lasVegasTransfers.length;

    for (const transfer of lasVegasTransfers) {
      if (!isEligibleTransferStatus(transfer.status, allowedStatuses)) {
        skipped++;
        console.log(`[CIN7 Transfer] Skipping ${transfer.transferNumber} due to status ${transfer.status}`);
        continue;
      }

      eligible++;

      try {
        // Fetch transfer detail to get line items (SKUs + quantities)
        if (transfer.id && transfer.lines.length === 0) {
          if (cin7RateLimited) {
            // Stop cleanly: nothing has been written for this transfer.
            errors.push(`Transfer ${transfer.transferNumber}: not attempted — CIN7 rate limit earlier in this run (${cin7RateLimited})`);
            skipped++;
            continue;
          }
          console.log(`[CIN7 Transfer] Fetching detail for ${transfer.transferNumber} (TaskID: ${transfer.id})`);
          try {
            const detail = await fetchCIN7TransferDetail(transfer.id, cin7);
            const detailLines = extractDetailLines(detail, transfer.transferNumber);
            if (detailLines.length > 0) {
              transfer.lines = detailLines;
              console.log(`[CIN7 Transfer] Got ${detailLines.length} line items for ${transfer.transferNumber}`);
            } else {
              console.warn(`[CIN7 Transfer] No line items from detail for ${transfer.transferNumber}`);
            }
            // Small delay to avoid rate limiting
            await new Promise((resolve) => setTimeout(resolve, 200));
          } catch (detailError) {
            const msg = detailError instanceof Error ? detailError.message : 'Unknown';
            if (isCin7RateLimitError(detailError)) {
              cin7RateLimited = detailError.deferred ? 'time budget for a Retry-After wait spent' : `still limited after ${detailError.attempts} calls`;
            }
            console.error(`[CIN7 Transfer] DETAIL FETCH FAILED for ${transfer.transferNumber}: ${msg}`);
            // DO NOT create order without line items — skip and retry next cycle
            errors.push(`Transfer ${transfer.transferNumber}: Detail fetch failed (no line items) - ${msg}`);
            skipped++;
            continue;
          }
        }

        // Skip if still no line items after detail fetch
        if (transfer.lines.length === 0) {
          console.warn(`[CIN7 Transfer] Skipping ${transfer.transferNumber} — no line items available`);
          errors.push(`Transfer ${transfer.transferNumber}: Skipped — no line items available after detail fetch`);
          skipped++;
          continue;
        }

        // Route based on transfer direction:
        //   - Destination = LV warehouse (inbound from manufacturer/3PL) → ShipHero Purchase Order
        //   - Destination = Amazon FBA (outbound from LV)                → ShipHero Order + FBA handoff
        const lasVegasAliases = options.lasVegasAliases || [...CIN7_TRANSFER_ASSUMPTIONS.lasVegasAliases];
        if (isInboundToLasVegas(transfer, lasVegasAliases)) {
          // INBOUND: create a ShipHero Purchase Order so warehouse can receive against it
          const poNumber = `CIN7-${transfer.transferNumber}`;

          // ⚠️ IDEMPOTENCY GUARD: ShipHero auto-assigns a new purchase_order_id
          // every time purchase_order_create is called with the same po_number,
          // so we MUST check the bridge table before firing. Without this check
          // the 20-min cron stacks duplicate POs (98 entries / 2 transfers = ~49
          // cycles observed 2026-05-07, each run overwrote the bridge row's
          // shiphero_order_id with the latest dupe — hiding the problem from the
          // upsert-by-conflict-key guard).
          const { data: existingRow } = await supabase
            .from('cin7_transfer_shiphero_orders')
            .select('shiphero_order_id, shiphero_order_number, synced_at, request_payload, status')
            .eq('cin7_transfer_id', transfer.id)
            .eq('cin7_destination', transfer.destinationName || '')
            .maybeSingle();

          const existingIsSyncedPO =
            existingRow &&
            existingRow.status === 'synced' &&
            existingRow.shiphero_order_id &&
            (existingRow.request_payload as any)?.type === 'purchase_order';

          if (existingIsSyncedPO) {
            console.log(
              `[CIN7 Transfer] Skipping PO create for ${poNumber} — already synced as ${existingRow.shiphero_order_number} (${existingRow.shiphero_order_id}) at ${existingRow.synced_at}`
            );
            skipped++;
            continue;
          }

          console.log(`[CIN7 Transfer] Creating ShipHero PO ${poNumber} (inbound to LV from ${transfer.sourceName || 'unknown'})`);

          const poResult = await createShipHeroPurchaseOrder(
            shipHeroWarehouse.credentials.accessToken,
            {
              poNumber,
              warehouseId: 'V2FyZWhvdXNlOjEzNTg3Mg==', // Clean Nutra LV warehouse (legacy 135872)
              customerAccountId: '95145',
              vendorName: transfer.sourceName || undefined,
              items: transfer.lines.map((line) => ({
                sku: line.sku,
                quantity: line.quantity,
                productName: line.name,
                pricePerUnit: line.unitCost ?? 0,
              })),
              note: [
                `CIN7 inbound transfer ${transfer.transferNumber}`,
                transfer.sourceName ? `From: ${transfer.sourceName}` : null,
                transfer.destinationName ? `To: ${transfer.destinationName}` : null,
                transfer.reference ? `Ref: ${transfer.reference}` : null,
              ].filter(Boolean).join('\n'),
            },
          );

          console.log(`[CIN7 Transfer] PO created: ${poResult.po_number} (${poResult.purchase_order_id})`);

          // Persist to bridge table so the sync is idempotent on re-runs
          const now = new Date().toISOString();
          await supabase.from('cin7_transfer_shiphero_orders').upsert(
            {
              cin7_transfer_id: transfer.id,
              cin7_transfer_number: transfer.transferNumber,
              cin7_destination: transfer.destinationName || '',
              cin7_source: transfer.sourceName || null,
              warehouse_provider: 'shiphero',
              shiphero_order_id: poResult.purchase_order_id,
              shiphero_order_number: poResult.po_number,
              status: 'synced',
              sync_attempts: 1,
              last_attempt_at: now,
              synced_at: now,
              request_payload: { type: 'purchase_order', poNumber, items: transfer.lines.map(l => ({ sku: l.sku, quantity: l.quantity })), rawTransfer: transfer.raw },
              response_payload: poResult,
              payload_snapshot: transfer.raw || {},
              error_message: null,
              last_error_at: null,
            },
            { onConflict: 'cin7_transfer_id,cin7_destination', ignoreDuplicates: false }
          );

          created++;
        } else {
          // OUTBOUND (→ FBA or unknown destination): create a ShipHero Order
          // TikTok FC → ship-to = the FC address from the CIN7 location. Any gap keeps the old Vegas
          // ship-to (the warehouse enters it as before) and is reported in errors — never blocks the order.
          let shipTo: ShipHeroTransferOrderInput['shippingAddress'] | undefined;
          if (tiktokFcCode(transfer.destinationName)) {
            try {
              if (!cin7Locations) {
                const locResp = await executeCIN7Request<{ LocationList?: Cin7Location[] }>('/ref/location', { Limit: '500' }, cin7);
                cin7Locations = locResp?.LocationList ?? [];
              }
              const st = buildTikTokShipTo(transfer.destinationName || '', cin7Locations);
              if (st.ok) shipTo = st.address;
              else errors.push(`Transfer ${transfer.transferNumber}: TikTok ship-to not set (${st.reason}) — warehouse must enter the FC address`);
            } catch (locErr) {
              errors.push(`Transfer ${transfer.transferNumber}: TikTok ship-to not set (CIN7 locations: ${locErr instanceof Error ? locErr.message : 'unknown'}) — warehouse must enter the FC address`);
            }
          }
          const result = await createShipHeroOrderFromCIN7Transfer({
            credentials: shipHeroWarehouse.credentials,
            warehouseName: shipHeroWarehouse.name,
            input: buildShipHeroTransferOrderInput(transfer, shipTo),
            cin7DestinationName: transfer.destinationName || undefined,
          });

          if (result.created || result.existingOrderId) {
            created++;
          } else {
            skipped++;
          }

          // If FBA-bound and freshly created, queue the FBA handoff. We do NOT
          // fire inside this loop any more.
          //
          // ⚠️ 2026-09-21 incident: this used to be a bare
          // `void fireFbaAutoSubmit(...)` right here. On a backlog day 19
          // transfers synced in a 24-second window, each kicking off the ~6-call
          // Amazon inbound workflow concurrently. Amazon throttled us: 9 handoffs
          // died with HTTP 429 / QuotaExceeded and 11 left half-built plans
          // (ACTIVE, items present, ZERO shipments) that transport-recovery
          // cannot resume and that cannot be re-fired without cancelling first.
          // 11 transfers / 17,072 units had to be recovered by hand.
          //
          // Handoffs are now drained AFTER the loop, serially and spaced out.
          if (result.created && isFbaDestination(transfer.destinationName)) {
            // ── KIT / MULTI-PACK WORK-ORDER GATE (2026-09-26) ──────────────
            // -2..-6 / -3PK multi-packs must be BUILT before Amazon gets a plan
            // (a plan against unbuilt kits cannot be cancelled with the
            // warehouse). -R<n> retries skip the gate. Gated rows keep
            // status='synced' but carry request_payload.work_order; the
            // reconciler refuses to fire them until the WO is COMPLETED and
            // api/cron/poll-work-orders flips that flag. One fire path.
            let gated = false;
            let kitGated = false;
            try {
              const gate = await applyKitWorkOrderGate(
                {
                  supabase,
                  shipheroToken: shipHeroWarehouse.credentials.accessToken,
                  resolveAmazonSku: async (sku: string) => (await lookupSkuMapping(sku))?.amz_sku ?? null,
                  sendTelegram,
                  collectNotice: (item) => pendingWorkOrderNotices.push(item),
                  resolveIdentity: resolveKitProductIdentity,
                  attachBarcode: (a) => attachKitBarcode(shipHeroWarehouse.credentials.accessToken, a),
                  // Pilot 'kits'/'all' or canary: the kit WO also carries CONFIRM LOTS.
                  confirmLots: useFloorSelection(transfer.transferNumber, true),
                },
                {
                  ...transfer,
                  shipheroOrderNumber: result.shipheroOrderNumber ?? result.orderNumber ?? null,
                  shipheroOrderId: result.shipheroOrderId ?? result.orderId ?? null,
                  reference: (transfer.raw as any)?.Reference ?? null,
                }
              );
              gated = gate.gated;
              kitGated = gate.gated;
              if (gated) {
                workOrdersCreated++;
                console.log(
                  `[kit-gate] ${transfer.transferNumber}: parked behind work order ${gate.workOrder!.ids.join(',')} ` +
                    `(${gate.workOrder!.kit_qty} × ${gate.workOrder!.kit_sku}, ${gate.workOrder!.reason}) — FBA handoff NOT queued`
                );
              }
            } catch (gateErr) {
              // Loud, not silent: a failed WO creation must not quietly fall
              // through to an ungated shipment. Record it on the row and skip
              // the handoff; the reconciler ledger will show the transfer.
              const msg = gateErr instanceof Error ? gateErr.message : String(gateErr);
              errors.push(`Transfer ${transfer.transferNumber}: kit work-order gate failed — ${msg}`);
              await supabase
                .from('cin7_transfer_shiphero_orders')
                .update({
                  last_fba_handoff_status: 'work_order_failed',
                  last_fba_handoff_detail: `${new Date().toISOString().slice(0, 16)}: kit gate could not create the ShipHero work order — ${msg}`.slice(0, 500),
                })
                .eq('cin7_transfer_id', transfer.id)
                .eq('cin7_destination', transfer.destinationName || '');
              gated = true; // treat as gated: do NOT fire
            }

            // ── PREFLIGHT (Weston 2026-10-01): never hand a transfer to
            //    auto-submit that will fail on missing ShipHero data or an
            //    Amazon listing problem. Floor-fixable → CUSTOM "DATA FIX" work
            //    order (same park/release path as the kit gate). Amazon-side →
            //    marketing notice + hold, no floor WO. Fail CLOSED on a gate
            //    error: do not fire.
            if (!gated) {
              try {
                const pf = await applyPreflightGate(
                  {
                    supabase,
                    shipheroToken: shipHeroWarehouse.credentials.accessToken,
                    gatherFacts: (sku, qty) => gatherPreflightFacts(
                      {
                        shipheroToken: shipHeroWarehouse.credentials.accessToken,
                        resolveAmazonSku: async (s) => { const m = await lookupSkuMapping(s); return m ? { amz_sku: m.amz_sku ?? null, amz_fnsku: m.amz_fnsku ?? null, amz_asin: m.amz_asin ?? null } : null; },
                        hasPriorShipmentRow: (s) => hasPriorFbaShipmentRow(supabase, s, transfer.transferNumber),
                        autoResolve: (s, bc) => autoResolveAmazonSku({ cin7Sku: s, shipheroBarcode: bc, db: supabase }),
                      },
                      sku, qty
                    ),
                    sendTelegram,
                  },
                  {
                    ...transfer,
                    shipheroOrderNumber: result.shipheroOrderNumber ?? result.orderNumber ?? null,
                  }
                );
                if (pf.gated) {
                  gated = true;
                  if (pf.hold === 'floor') workOrdersCreated++;
                  console.log(
                    `[preflight] ${transfer.transferNumber}: ${pf.hold} hold — ` +
                      pf.result.blockers.map((b) => b.code).join('+') +
                      (pf.workOrder ? ` (work order ${pf.workOrder.ids.join(',')})` : '') +
                      ' — FBA handoff NOT queued'
                  );
                }
              } catch (pfErr) {
                const msg = pfErr instanceof Error ? pfErr.message : String(pfErr);
                errors.push(`Transfer ${transfer.transferNumber}: preflight gate failed — ${msg}`);
                await supabase
                  .from('cin7_transfer_shiphero_orders')
                  .update({
                    last_fba_handoff_status: 'work_order_failed',
                    last_fba_handoff_detail: `${new Date().toISOString().slice(0, 16)}: preflight could not run / create the work order — ${msg}`.slice(0, 500),
                  })
                  .eq('cin7_transfer_id', transfer.id)
                  .eq('cin7_destination', transfer.destinationName || '');
                gated = true;
              }
            }

            // ── FLOOR LOT SELECTION (Weston-approved proposal, 2026-12-02) ──
            //    Behind FBA_FLOOR_LOT_SELECTION (default 'all' since 12/05; 'off' = kill switch).
            //    Kit transfers: the kit WO already parks the
            //    row; mark it so the reconciler labels the floor's lots after
            //    the WO completes. Others ('all' / canary list): park behind a
            //    CONFIRM LOTS work order instead of queueing the handoff now.
            //    Fail CLOSED: an error here does NOT fall back to old labels.
            const kitParked = kitGated;
            if (useFloorSelection(transfer.transferNumber, kitParked)) {
              try {
                if (kitParked) {
                  await markFloorSelectionRow(supabase, transfer.id, transfer.destinationName || '');
                  console.log(`[confirm-lots] ${transfer.transferNumber}: kit work order also carries CONFIRM LOTS — labels follow the floor's selection`);
                } else if (!gated) {
                  const st = await parkForLotConfirmation(
                    { supabase, shipheroToken: shipHeroWarehouse.credentials.accessToken, sendTelegram },
                    { id: transfer.id, transferNumber: transfer.transferNumber, destinationName: transfer.destinationName, lines: transfer.lines.map((l) => ({ sku: l.sku, quantity: l.quantity })), shipheroOrderNumber: result.shipheroOrderNumber ?? result.orderNumber ?? null },
                  );
                  workOrdersCreated++;
                  gated = true;
                  console.log(`[confirm-lots] ${transfer.transferNumber}: parked behind CONFIRM LOTS work order ${st.ids.join(',')} — FBA handoff NOT queued`);
                }
              } catch (clErr) {
                const msg = clErr instanceof Error ? clErr.message : String(clErr);
                errors.push(`Transfer ${transfer.transferNumber}: confirm-lots gate failed — ${msg}`);
                await supabase.from('cin7_transfer_shiphero_orders').update({
                  last_fba_handoff_status: 'work_order_failed',
                  last_fba_handoff_detail: `${new Date().toISOString().slice(0, 16)}: CONFIRM LOTS work order could not be created — ${msg}`.slice(0, 500),
                }).eq('cin7_transfer_id', transfer.id).eq('cin7_destination', transfer.destinationName || '');
                gated = true;
              }
            }

            if (!gated) {
              // auto-submit labels exactly these lots instead of re-running
              // FEFO. Lines with no lot fall back to FEFO as before.
              pendingFbaHandoffs.push({
                cin7TransferNumber: transfer.transferNumber,
                items: toLotItems(transfer.lines),
              });
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        errors.push(`Transfer ${transfer.transferNumber}: ${message}`);
      }
    }

    if (pendingWorkOrderNotices.length > 0) {
      try {
        const okSent = await sendTelegram(buildWorkOrdersDigestNotice(pendingWorkOrderNotices));
        console.log(`[kit-gate] posted ${pendingWorkOrderNotices.length} work-order notice(s) as one message: ${okSent ? 'delivered' : 'NOT delivered'}`);
      } catch (e) {
        console.warn(`[kit-gate] work-order digest notice failed (non-fatal): ${e instanceof Error ? e.message : e}`);
      }
    }

    // Drain the FBA handoff queue serially with spacing so we never stampede
    // the Amazon SP-API quota (see the 2026-09-21 note above). Each handoff
    // POSTs to /api/fba/auto-submit, which runs in its OWN Vercel invocation
    // with maxDuration=300s; fireFbaAutoSubmit disconnects after 30s. Spacing
    // the *starts* keeps concurrent Amazon workflows to roughly one or two
    // rather than N. Deliberately awaited: the sync cron finishing early is
    // worth less than handoffs that actually succeed.
    if (pendingFbaHandoffs.length > 0) {
      const drainStart = Date.now();
      console.log(
        `[CIN7 Transfer] Draining ${pendingFbaHandoffs.length} FBA handoff(s) ` +
          `serially, ${FBA_HANDOFF_STAGGER_MS}ms apart`
      );
      for (let i = 0; i < pendingFbaHandoffs.length; i++) {
        if (Date.now() - drainStart > FBA_HANDOFF_DRAIN_BUDGET_MS || Date.now() - startedAt > RUN_HANDOFF_CUTOFF_MS) {
          const left = pendingFbaHandoffs.slice(i).map((h) => h.cin7TransferNumber);
          console.warn(
            `[CIN7 Transfer] Handoff drain budget spent — deferring ${left.length} ` +
              `handoff(s) to the reconciler: ${left.join(', ')}`
          );
          break;
        }
        if (i > 0) {
          await new Promise((r) => setTimeout(r, FBA_HANDOFF_STAGGER_MS));
        }
        try {
          await fireFbaAutoSubmit(pendingFbaHandoffs[i]);
        } catch (err: any) {
          // fireFbaAutoSubmit already records dispatch_failed on the bridge row;
          // never let one bad handoff abort the rest of the queue.
          console.warn(
            `[CIN7 Transfer] FBA handoff threw for ` +
              `${pendingFbaHandoffs[i].cin7TransferNumber}: ${err?.message || err}`
          );
        }
      }
    }

    return {
      success: errors.length === 0,
      fetched,
      filteredLasVegas,
      eligible,
      created,
      skipped,
      errors,
      shipHeroWarehouse: {
        id: shipHeroWarehouse.id,
        name: shipHeroWarehouse.name,
      },
      duration_ms: Date.now() - startedAt,
      modifiedSince: options.modifiedSince || null,
      // Visible on every tick so a narrowed scope can't hide again (12/03-12/05
      // the default was 'kits' and non-kit transfers kept comment-lot labels).
      floor_lot_selection_mode: floorLotMode(),
      ...cin7Stats(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    errors.unshift(message);

    return {
      success: false,
      fetched,
      filteredLasVegas,
      eligible,
      created,
      skipped,
      errors,
      shipHeroWarehouse: null,
      duration_ms: Date.now() - startedAt,
      modifiedSince: options.modifiedSince || null,
      ...cin7Stats(),
      cin7_deferred: cin7RateLimited !== null || isCin7RateLimitError(error),
    };
  }
}
