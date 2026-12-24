/**
 * DummyProvider - fully simulated payment provider.
 *
 * Self-contained simulator that maintains its own state file: variants,
 * products, coupons, subscriptions. Implements the full PaymentProvider
 * interface (Price mode + Product mode + coupon validation + pause/resume +
 * listVariants + migrateSubscriptionPrice) so the boundary can be exercised
 * end-to-end before any real provider lands.
 *
 * State file: /data/global/payment-providers/dummy/state.json
 *
 * The cache follows premium-tiers.json's rule (decision 12 of NB10): the bot
 * process holds the writer lock and never reloads; the web UI reloads when the
 * file, read through the queue, differs from the text it last loaded or saved.
 * On a Postgres bot the file is a shared key (NB6): a save carries the sha its
 * cache was built on, another machine's change applied here drops the cache,
 * and a method that changes a record answers once its op settled, as an
 * external provider answers once its API stored the change.
 */

import { randomUUID } from 'crypto';
import { dataPath } from '../../../../utils/dataRoot';
import { resolveDataBackend } from '../../../../utils/envLoader';
import { DataBackendUnavailableError, onSharedApplied, onWriterTake, readRawStrict, saveDataTracked, type DataOptions } from '../dataManager';
import { markRetried, outsideLedgers, recordRefusal, type LedgerCause } from '../dataBackends/writeLedger';
import { errnoOf, isBotProcess, registerCacheStop, stopCause, stopWords, unregisterCacheStop, type StopKind } from '../premiumManager';
import { failItems, landItems, makeItem, newCarry, runItems, type Carry, type Item, type ItemSink, type SaveOp, type SaveOutcome } from '../premiumItems';
import { rowOutcome, shaOf, type RowTicket } from '../sharedStore';
import { getPaymentRegistry } from './paymentRegistry';
import { isDiscordId, parseHolder, type HolderKey, type HolderKind } from '../premiumHolder';
import { isMaintenanceGateClosed, MaintenanceRefusal, orderRefusesGlobalWrite, runHeldResave } from '../maintenanceGate';
import { OpenWork } from '../openWork';
import { writerLockDepth } from '../writerLock';
import type {
  PaymentProvider,
  ProviderCapabilities,
  ProviderSubscriptionState,
  ProviderSubscriptionRef,
  InitiateOpts,
  InitiateResult,
  OfferingVariant,
  ProviderCouponValidation,
  SubscriptionView,
  WalkBatch,
} from './paymentTypes';

// ============================================================================
// STATE SHAPE
// ============================================================================

/** A simulated variant the admin has registered. */
interface DummyVariant {
  variantId: string;
  label: string;
  amount: number;        // minor units
  currency: string;      // ISO 4217
  durationDays: number | null;
  trialDays?: number;
  recurring: boolean;
  active: boolean;
}

/** A simulated product (group of variants) for Product-mode testing. */
interface DummyProduct {
  productId: string;
  label: string;
  description?: string;
  variantIds: string[];
}

/** A simulated coupon. percentOff XOR extraDays. */
interface DummyCoupon {
  code: string;
  description?: string;
  percentOff?: number;
  extraDays?: number;
  maxUses?: number;
  usedCount: number;
  createdAt: string;
  expiresAt?: string;
}

/** A live or historical simulated subscription. */
interface DummyRecord {
  providerSubId: string;
  holder: HolderKey;
  /** The Discord user who paid; for a user holder, that user. */
  buyerId: string;
  tierId: string;
  offeringId: string;
  variantId: string;
  durationDays: number | null;
  startDate: string;
  endDate: string | null;
  autoRenew: boolean;
  status: 'active' | 'paused' | 'expired';
  /** When set, the provider is treating this sub as paused. */
  paused?: boolean;
  pausedAt?: string;
  /** ISO when the pause is expected to lift; null = indefinite. */
  resumesAt?: string | null;
  couponCode?: string;
  meta?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

interface DummyState {
  variants: Record<string, DummyVariant>;
  products: Record<string, DummyProduct>;
  coupons: Record<string, DummyCoupon>;
  subscriptions: Record<string, DummyRecord>;
  nextId: number;
}

type WalkEvent = WalkBatch['events'][number];

const STATE_PATH = dataPath('global', 'payment-providers', 'dummy', 'state.json');
const STATE_FILE = 'payment-providers/dummy/state.json';
/** The document the facade names state.json by in a ledger's refusals. */
const STATE_DOC = 'global:payment-providers/dummy/state.json';
/** The shared keys of a Postgres bot: state.json, and premium's file the tick's writes are built on (NB6 decision 102). */
const STATE_KEY = 'global/payment-providers/dummy/state.json';
const PREMIUM_KEY = 'global/premium-tiers.json';
const SAVE_OPTIONS: DataOptions = { scope: 'global', category: 'payment-providers/dummy' };
const DAY_MS = 24 * 60 * 60 * 1000;
const LOAD_RETRY_MS = 5_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** How long a method waits for its op's outcome (CONFIRM_MS, replyGate.ts). */
const CONFIRM_MS = 8_000;
/** The kinds of the Dummy provider's open work (NX5 ruling G8-14), as a maintenance answer names them. */
const PURCHASE_WORK = 'purchase(s) not saved yet';
const SAVE_WORK = 'save(s) of state.json waiting for the database';
/** T26's words for a field's value: a null endDate is "no end date", a null resumesAt "none". */
const fieldWords = (field: string, value: unknown): string =>
  value === null && field === 'endDate' ? 'no end date' : value === null && field === 'resumesAt' ? 'none' : String(value);
/** The fields of a record the tick compares with premium's copy, in T26's order. */
const VIEW_FIELDS = ['status', 'endDate', 'autoRenew', 'variantId', 'resumesAt'] as const;

const liveProviders = new Set<DummyProvider>();

/** Drops every Dummy cache of this process (at a take of the writer lock, and after a local op that was not ok). */
export function invalidateDummyCaches(): void {
  for (const provider of liveProviders) provider.invalidate();
}

// What this process knew of state.json may be stale after another holder of the writer lock.
onWriterTake(invalidateDummyCaches);

/** Decision 27's cause words for a refused Dummy change. */
function causeWords(cause: string): string {
  return cause === 'changed-elsewhere' ? 'another machine changed premium-tiers.json (or the Dummy state) at the same time' : cause;
}

/** T20: the Dummy provider's error for a change its op did not store. */
function notSavedError(cause: string): Error {
  return new Error(`The Dummy provider did not save this change (${causeWords(cause)}), so nothing was changed at the provider.`);
}

/** Why a save is held for a retry: its words in TH1 and in the last stop's log. */
type HeldCause = 'disk' | 'order' | 'database' | 'other';

const HELD_WORDS: Record<HeldCause, { reason: string; changes: string }> = {
  disk: { reason: 'the disk did not take the write', changes: 'the disk refused' },
  order: { reason: 'a maintenance save order holds the write', changes: 'a maintenance save order held' },
  database: { reason: 'the database did not take the write', changes: 'the database did not take' },
  other: { reason: 'storage refused the write for now', changes: 'the storage refused' },
};

/** The words a held save's cause is told in; 'maintenance' is a save order's only while one refuses global writes. */
function heldCauseOf(cause: LedgerCause, threw: boolean): HeldCause {
  if (threw) return 'other';
  if (cause === 'storage-failing' || cause === 'io') return 'disk';
  if (cause === 'database-unreachable' || cause === 'database-backlog') return 'database';
  if (cause === 'maintenance' && orderRefusesGlobalWrite()) return 'order';
  return 'other';
}

/** TH1: T23's reason for a purchase whose save is held and the Dummy provider retries. */
const heldReason = (cause: HeldCause): string => `${HELD_WORDS[cause].reason} and the Dummy provider is trying again`;

/**
 * T23: a change the database did not confirm; `code` and `reason` let premium word its warnings (decision 88). A
 * purchase gives the kind of its holder, whose tail says where the purchase is found (DT1 for a user).
 */
function unconfirmedError(reason: string, purchase: HolderKind | null): Error {
  const tail = purchase === 'guild'
    ? ' If the purchase was saved, it is listed under "Subscriptions needing attention" on this server\'s subscription page, where it can be adopted or cancelled.'
    : purchase === 'user'
      ? " If the purchase was saved, the Dummy provider holds it for this user and the bot does not. A bot dev finds it with `smdb api GET /api/appstore/premium/users/<user id>/orphans`, then adopts it (POST .../orphans/dummy/<subscription id>/adopt) or cancels it (DELETE .../orphans/dummy/<subscription id>)."
      : " If the provider saved it, the Dummy provider puts the subscription back to the bot's copy within about 2 minutes.";
  return Object.assign(new Error(`Can't confirm that the Dummy provider saved this change (${reason}), so the bot did not apply it. Check the subscription before trying again.${tail}`), {
    code: 'unconfirmed',
    reason,
  });
}

function shownText(text: unknown): string {
  try {
    return String(text);
  } catch {
    return typeof text;
  }
}

/** What is wrong with a record's or a purchase's owner: its holder, its buyer, or a user paid for by someone else. */
function ownerFault(holder: unknown, buyerId: unknown): 'holder' | 'buyer' | 'other-buyer' | null {
  const parsed = parseHolder(holder);
  if (!parsed) return 'holder';
  if (!isDiscordId(buyerId)) return 'buyer';
  if (parsed.kind === 'user' && buyerId !== parsed.id) return 'other-buyer';
  return null;
}

/** The load keeps a record only when it is one this version writes, under its own id. */
function recordFits(record: unknown, key: string): boolean {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const r = record as Record<string, unknown>;
  return typeof r.providerSubId === 'string' && r.providerSubId === key && ownerFault(r.holder, r.buyerId) === null
    && (r.status === 'active' || r.status === 'paused' || r.status === 'expired');
}

/** DX1 to DX3: the Dummy's own refusal of a purchase owner its load would not keep. */
function ownerFaultError(fault: 'holder' | 'buyer' | 'other-buyer', holder: unknown): Error {
  if (fault === 'holder') return new Error(`The Dummy provider sold nothing: '${shownText(holder)}' is not a holder (expected guild:<id> or user:<id> with a Discord id).`);
  if (fault === 'buyer') return new Error('The Dummy provider sold nothing: the purchase names no Discord user who pays.');
  return new Error("The Dummy provider sold nothing: a user's subscription is paid by that user, and the buyer given is someone else.");
}

/** T25: a call on a record that has nothing to change; premium ends its own copy on the code (sheet P2, section 4). */
const notFound = (id: string) => Object.assign(new Error(`Dummy subscription '${id}' not found.`), { code: 'not-found' });

/**
 * Seed state on first run so testing has something to click on out of the box.
 * Host can edit / add via the admin UI (stage 2 work).
 */
function buildSeedState(): DummyState {
  const nowIso = new Date().toISOString();
  const variants: Record<string, DummyVariant> = {
    dummy_monthly_999: { variantId: 'dummy_monthly_999', label: 'Monthly', amount: 999, currency: 'USD', durationDays: 30, recurring: true, active: true },
    dummy_yearly_9999: { variantId: 'dummy_yearly_9999', label: 'Yearly (save 16%)', amount: 9999, currency: 'USD', durationDays: 365, recurring: true, active: true },
    dummy_lifetime_19999: { variantId: 'dummy_lifetime_19999', label: 'Lifetime', amount: 19999, currency: 'USD', durationDays: null, recurring: false, active: true },
    dummy_weekly_249: { variantId: 'dummy_weekly_249', label: 'Weekly', amount: 249, currency: 'USD', durationDays: 7, recurring: true, active: true },
  };
  const products: Record<string, DummyProduct> = {
    dummy_product_standard: {
      productId: 'dummy_product_standard',
      label: 'Standard plan',
      description: 'Pick a billing cadence; all give the same access.',
      variantIds: ['dummy_weekly_249', 'dummy_monthly_999', 'dummy_yearly_9999', 'dummy_lifetime_19999'],
    },
  };
  const coupons: Record<string, DummyCoupon> = {
    TEST20: { code: 'TEST20', description: '20% off (built-in test coupon)', percentOff: 20, usedCount: 0, createdAt: nowIso },
    FREEWEEK: { code: 'FREEWEEK', description: '+7 free days (built-in test coupon)', extraDays: 7, usedCount: 0, createdAt: nowIso },
    EXPIRED: { code: 'EXPIRED', description: 'Always-expired test coupon', percentOff: 50, usedCount: 0, createdAt: nowIso, expiresAt: '2000-01-01T00:00:00.000Z' },
  };
  return { variants, products, coupons, subscriptions: {}, nextId: 1 };
}

// ============================================================================
// CAPABILITIES
// ============================================================================

const CAPABILITIES: ProviderCapabilities = {
  canInitiatePurchase: true,
  supportsCancel: true,
  supportsReactivate: true,
  supportsCoupons: true,
  supportsPause: true,
  supportsMultipleVariants: true,
  supportsProductMode: true,
  supportsHostedPicker: false, // Dummy renders no hosted page
  supportsCustomerPortal: false,
  supportsAnnualBilling: true,
  supportsPriceMigration: true,
  mechanism: 'immediate',
  variantIdLabel: 'Dummy Variant ID',
  productIdLabel: 'Dummy Product ID',
  sells: ['guild', 'user'],
};

// ============================================================================
// PROVIDER
// ============================================================================

export class DummyProvider implements PaymentProvider {
  readonly id = 'dummy';
  readonly displayName = 'Dummy (Development)';
  readonly capabilities = CAPABILITIES;

  private state: DummyState = buildSeedState();
  /** The cache holds a loaded state; lastRaw is the text it was loaded from or last saved as (undefined: not known). */
  private loaded = false;
  private lastRaw: string | null | undefined = undefined;
  /** Decision 13's lastSha: the sha of lastRaw, 'absent' for the seed with no file; the base of the next save. */
  private lastSha: string | undefined = undefined;
  private unreadable: string | null = null;
  private loggedCause: string | null = null;
  private loggedRecheck: string | null = null;
  /** The shas of the texts whose left-out records were logged (DL1), once per content. */
  private loggedLeftOut = new Set<string>();
  private lastLoadTry = -Infinity;
  private tickTimer: NodeJS.Timeout | null = null;
  /** Set by the final stop step or a deposition: from then on nothing is written. */
  private stopped: StopKind | null = null;
  private saveHeld = false;
  private heldCause: HeldCause = 'disk';
  private unstorableSave = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay = RETRY_FIRST_MS;
  private disposed = false;
  /** Ops of state.json from this process accepted and not settled (decision 96's gate). */
  private openSaves = 0;
  /** Held saves' handles, answered with the op of the save that next takes the cache (decision 64). */
  private heldWaits: Array<(outcome: Promise<SaveOutcome>) => void> = [];
  private lastRefusal: string = 'io';
  /** Decision 94's seen: per record, its updatedAt and premium's answer at the last run that found a difference. */
  private seen = new Map<string, { updatedAt: string; answer: string }>();
  private offApplied: (() => void) | null = null;
  /** NX5 ruling G8-14: every piece of the Dummy provider's asynchronous work, open until it wrote or gave up. */
  private readonly work = new OpenWork('the Dummy provider');

  constructor() {
    liveProviders.add(this);
    if (isBotProcess()) registerCacheStop(this);
    // Decision 13: another machine's change applied to the mirror drops the cache; the next use loads it.
    this.offApplied = onSharedApplied(STATE_KEY, () => this.invalidate());
  }

  isConfigured(): boolean {
    return true; // Dummy is always usable
  }

  // ============================================================================
  // STATE I/O
  // ============================================================================

  /** Reads state.json and records nothing in the caller's ledger: absent gives the seed in memory, written by the first save. */
  private load(): void {
    this.lastLoadTry = Date.now();
    let raw: string | null;
    let loaded: Partial<DummyState> | null = null;
    try {
      raw = readRawStrict(STATE_PATH);
      if (raw !== null) {
        try {
          loaded = JSON.parse(raw) as Partial<DummyState>;
          if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) throw new Error('not a JSON object');
        } catch (error) {
          throw new Error(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      this.becomeUnreadable(errnoOf(error));
      return;
    }
    this.state = loaded
      ? {
          variants: loaded.variants && typeof loaded.variants === 'object' ? loaded.variants : buildSeedState().variants,
          products: loaded.products && typeof loaded.products === 'object' ? loaded.products : buildSeedState().products,
          coupons: loaded.coupons && typeof loaded.coupons === 'object' ? loaded.coupons : buildSeedState().coupons,
          subscriptions: {},
          nextId: loaded.nextId || 1,
        }
      : buildSeedState();
    let leftOut = 0;
    if (loaded && loaded.subscriptions && typeof loaded.subscriptions === 'object') {
      for (const [key, record] of Object.entries(loaded.subscriptions as Record<string, unknown>)) {
        if (recordFits(record, key)) this.state.subscriptions[key] = record as DummyRecord;
        else leftOut++;
      }
    }
    this.lastRaw = raw;
    this.lastSha = raw === null ? 'absent' : shaOf(Buffer.from(raw, 'utf8'));
    if (leftOut > 0 && !this.loggedLeftOut.has(this.lastSha)) {
      this.loggedLeftOut.add(this.lastSha);
      console.error(`[DummyProvider] ${STATE_FILE} holds ${leftOut} subscription record(s) this version does not read (its holder, buyer, id or status is not one this version writes). They are not loaded, and the next Dummy save writes the file without them. The bot may still hold a subscription for one of them: "Cancel & remove now" on a server's subscription page or smdb api POST /api/appstore/premium/users/<user id>/paid/expire-now for a user removes an active one from the bot, and "Cancel & remove" on a server's subscription page or smdb api DELETE /api/appstore/premium/users/<user id>/paused/<subscription id> for a user removes a queued one.`);
    }
    this.loaded = true;
    if (this.unreadable) console.log(`[DummyProvider] ${STATE_FILE} can be read again`);
    this.unreadable = null;
    this.loggedCause = null;
  }

  private becomeUnreadable(cause: string): void {
    this.unreadable = cause;
    this.loaded = false;
    this.lastRaw = undefined;
    this.state = buildSeedState();
    if (this.loggedCause === cause) return;
    this.loggedCause = cause;
    console.error(`[DummyProvider] ${STATE_FILE} cannot be read (${cause}); the Dummy provider answers from its seed and its changes are refused until it can be read`);
  }

  private ensureLoaded(): void {
    if (this.loaded) {
      if (isBotProcess() || this.lastRaw === undefined || writerLockDepth() > 0) return;
      let raw: string | null;
      try {
        raw = readRawStrict(STATE_PATH);
      } catch (error) {
        const cause = errnoOf(error);
        if (this.loggedRecheck !== cause) {
          this.loggedRecheck = cause;
          console.error(`[DummyProvider] ${STATE_FILE} could not be read to check for changes (${cause}); kept the loaded copy`);
        }
        return;
      }
      this.loggedRecheck = null;
      if (raw === this.lastRaw) return;
    } else if (this.unreadable !== null && Date.now() - this.lastLoadTry < LOAD_RETRY_MS) {
      return;
    }
    this.load();
  }

  /** Drops the cache (another machine's change applied, a take of the writer lock, an op not stored, a local op that was not ok). */
  invalidate(): void {
    // A held save keeps the state it was made from until its retry is sent, so a change applied meanwhile refuses it.
    if (this.saveHeld) return;
    this.loaded = false;
    this.lastRaw = undefined;
    this.lastLoadTry = -Infinity;
  }

  /** The refusal text of a dummy.* op while state.json cannot be read; null when it can. */
  cannotReadText(): string | null {
    this.ensureLoaded();
    return this.unreadable === null ? null : `${STATE_FILE} cannot be read (${this.unreadable}); nothing was saved. Fix or restore the file, then try again.`;
  }

  /** A mutating method's entry check: true when it must refuse, recorded in the current ledger, before it changes the state. */
  private refusedAtEntry(): boolean {
    this.ensureLoaded();
    const cause: LedgerCause | null = this.stopped ? stopCause(this.stopped) : this.unreadable !== null ? 'io'
      : orderRefusesGlobalWrite() ? 'maintenance' : null;
    if (!cause) return false;
    recordRefusal(cause, STATE_DOC);
    return true;
  }

  /** A provider call the PremiumManager makes: it fails, with nothing changed, while the state cannot be written. */
  private refuseCall(): void {
    if (!this.refusedAtEntry()) return;
    if (this.stopped) throw new Error(`The Dummy provider changed nothing: ${stopWords(this.stopped)}.`);
    if (this.unreadable !== null) throw new Error(`The Dummy provider changed nothing: ${STATE_FILE} cannot be read (${this.unreadable}).`);
    throw new MaintenanceRefusal('The Dummy provider changed nothing: the bot is in maintenance.');
  }

  private sharedBackend(): boolean {
    return resolveDataBackend() === 'postgres';
  }

  /**
   * Saves the whole state (NB6 decision 63): the save takes the carry's items into its op. In the bot a save the disk
   * refuses stays in the cache and is retried (it answers held); a refusal of the stop or a deposition, and every save
   * while the state cannot be read, is not. The tick's save (`tick`) carries premium's sha as a check on a Postgres bot
   * and is never held (decision 102). null: refused; the cache is dropped then (decision 71).
   */
  private save(opts: { carry?: Carry; tick?: { premiumSha: string | null } } = {}): SaveOp | null {
    const items = opts.carry ? opts.carry.items.splice(0) : [];
    if (this.stopped) {
      recordRefusal(stopCause(this.stopped), STATE_DOC);
      this.refuseItems(items, stopCause(this.stopped));
      return null;
    }
    if (this.unreadable !== null) {
      recordRefusal('io', STATE_DOC);
      this.refuseItems(items, 'io');
      return null;
    }
    return this.writeState(items, opts.tick);
  }

  private writeState(items: Item[] = [], tick?: { premiumSha: string | null }): SaveOp | null {
    const content = JSON.stringify(this.state, null, 2);
    const shared = this.sharedBackend();
    const options: DataOptions = shared
      ? {
          ...SAVE_OPTIONS,
          ...(this.lastSha !== undefined ? { baseSha: this.lastSha } : {}),
          ...(tick ? { check: { [PREMIUM_KEY]: tick.premiumSha } } : {}),
        }
      : SAVE_OPTIONS;
    let cause: LedgerCause;
    let threw = false;
    try {
      const tracked = saveDataTracked('state.json', options, this.state);
      if (tracked.outcome === 'saved') {
        this.lastRaw = content;
        this.lastSha = shaOf(Buffer.from(content, 'utf8'));
        this.saveHeld = false;
        this.unstorableSave = false;
        if (tracked.ticket.kind === 'row') {
          const outcome = this.watchOp(tracked.ticket, items);
          this.answerWaits(outcome);
          return { key: STATE_KEY, outcome, ticket: tracked.ticket };
        }
        this.answerWaits(null);
        runItems(items);
        return { key: STATE_KEY, outcome: null, ticket: tracked.ticket };
      }
      cause = tracked.outcome === 'frozen' ? 'frozen' : tracked.cause;
    } catch (error) {
      if (error instanceof DataBackendUnavailableError) {
        cause = error.causeKey;
      } else {
        console.error('[DummyProvider] Failed to save state:', error);
        recordRefusal('io', STATE_DOC);
        cause = 'io';
        threw = true;
      }
    }
    if (cause === 'unstorable') {
      this.saveHeld = false;
      this.unstorableSave = true;
      return this.refused(items, cause);
    }
    if (tick || cause === 'node-stopping' || cause === 'writer-lost' || !isBotProcess()) return this.refused(items, cause);
    this.saveHeld = true;
    this.heldCause = heldCauseOf(cause, threw);
    markRetried(STATE_DOC);
    this.armRetry();
    if (shared) return { key: STATE_KEY, outcome: new Promise(resolve => this.heldWaits.push(resolve)) };
    runItems(items);
    return { key: STATE_KEY, outcome: null };
  }

  /** A save refused at the accept and not held: the change is not stored, so the cache drops it (decision 71). */
  private refused(items: Item[], cause: LedgerCause): null {
    this.invalidate();
    this.refuseItems(items, cause);
    const waits = this.heldWaits.splice(0);
    for (const resolve of waits) resolve(Promise.resolve({ refused: cause }));
    return null;
  }

  /** The held saves' handles answer with the op of the save that took the cache. */
  private answerWaits(outcome: Promise<SaveOutcome> | null): void {
    const waits = this.heldWaits.splice(0);
    for (const resolve of waits) resolve(outcome ?? Promise.resolve<SaveOutcome>('landed'));
  }

  /** Settles a save's items with its op (decision 64); an op refused or 'unconfirmed' drops the cache (decision 71). */
  private watchOp(ticket: RowTicket, items: Item[]): Promise<SaveOutcome> {
    this.openSaves += 1;
    return this.work.track(SAVE_WORK, rowOutcome(ticket).then((outcome): SaveOutcome => {
      this.openSaves -= 1;
      if (outcome === 'landed') {
        landItems(items, ticket);
        return 'landed';
      }
      this.invalidate();
      if (outcome === 'unconfirmed') {
        failItems(items, 'unconfirmed', this.itemSink);
        return 'unconfirmed';
      }
      const cause = outcome.refused.cause;
      failItems(items, { refused: cause, words: causeWords(cause) }, this.itemSink);
      return { refused: cause };
    }));
  }

  private refuseItems(items: Item[], cause: LedgerCause): void {
    this.lastRefusal = cause;
    if (items.length > 0) failItems(items, { refused: cause, words: causeWords(cause) }, this.itemSink);
  }

  private readonly itemSink: ItemSink = {
    stopWords: () => (this.stopped ? stopWords(this.stopped) : null),
    writeMarked: () => undefined,
  };

  /**
   * Decision 71: a method's answer once its op settled. Refused at the accept or at the flush: T20; 'unconfirmed' or
   * no outcome within 8 s: T23 (the op goes on, and its outcome still drops the cache). A JSON bot's write is judged
   * by NB10's verdict in the op's ledger, so it answers at the accept.
   */
  private async settled(op: SaveOp | null, purchase: HolderKind | null): Promise<void> {
    if (op === null) throw notSavedError(this.lastRefusal);
    if (op.outcome === null) return;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'bound'>(resolve => {
      timer = setTimeout(() => resolve('bound'), CONFIRM_MS);
      timer.unref?.();
    });
    const outcome = await Promise.race([op.outcome, bound]);
    if (timer) clearTimeout(timer);
    if (outcome === 'landed') return;
    if (outcome === 'bound') throw unconfirmedError('the database did not confirm it within 8 s', purchase);
    if (outcome === 'unconfirmed') throw unconfirmedError("the database's answer was lost", purchase);
    throw notSavedError(outcome.refused);
  }

  /** A held save sent again outside any ledger; the change was accepted, so a save order's refusal does not refuse it (NX5 ruling G8-9). */
  private resend(): void {
    outsideLedgers(() => runHeldResave(() => this.writeState()));
  }

  /** The save run behind a maintenance answer: the held save once now; the retry timer keeps its turn if it stays held. */
  resaveHeld(): void {
    if (this.stopped || this.disposed || !this.saveHeld) return;
    this.resend();
  }

  heldFiles(): string[] {
    return this.saveHeld && !this.disposed ? [STATE_PATH] : [];
  }

  /** NX5 ruling G8-14: the Dummy provider's open asynchronous work in words; null when none is open. */
  openWork(): string | null {
    return this.disposed ? null : this.work.words();
  }

  private armRetry(): void {
    if (this.retryTimer || this.stopped || this.disposed) return;
    this.retryTimer = outsideLedgers(() => setTimeout(() => {
      this.retryTimer = null;
      if (this.stopped || !this.saveHeld) return;
      this.resend();
      if (this.saveHeld) {
        this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
        this.armRetry();
      } else {
        this.retryDelay = RETRY_FIRST_MS;
      }
    }, this.retryDelay));
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** A deposition: nothing more is written. */
  markStopped(kind: StopKind): void {
    if (this.stopped) return;
    this.stopped = kind;
    this.clearRetry();
  }

  /** The final stop step: stops the retry and the tick, makes one last save of a held change, sets stopped and logs what is held. */
  finalStop(): void {
    if (this.disposed) return;
    this.clearRetry();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (!this.stopped) {
      if (this.saveHeld) this.resend();
      this.clearRetry();
      this.stopped = 'stopping';
    }
    const lost = this.stopped === 'deposed' ? 'lost: another process took the data files' : 'lost with this stop';
    if (this.saveHeld) {
      console.error(`[DummyProvider] ${STATE_FILE} holds changes ${HELD_WORDS[this.heldCause].changes}; they are ${lost}`);
    } else if (this.unstorableSave) {
      console.error(`[DummyProvider] ${STATE_FILE} holds changes too large to store (one write holds at most 4 MiB); they are ${lost}`);
    }
  }

  private toOfferingVariant(v: DummyVariant): OfferingVariant {
    return {
      variantId: v.variantId,
      label: v.label,
      amount: v.amount,
      currency: v.currency,
      durationDays: v.durationDays,
      ...(v.trialDays !== undefined ? { trialDays: v.trialDays } : {}),
      recurring: v.recurring,
      active: v.active,
    };
  }

  private stateFrom(r: DummyRecord): ProviderSubscriptionState {
    return {
      status: r.paused ? 'paused' : r.status,
      startDate: r.startDate,
      endDate: r.endDate,
      autoRenew: r.autoRenew,
      meta: r.meta,
    };
  }

  // ============================================================================
  // VARIANT / PRODUCT QUERIES (used by the boundary)
  // ============================================================================

  async listVariants(productId: string): Promise<OfferingVariant[]> {
    this.ensureLoaded();
    const product = this.state.products[productId];
    if (!product) return [];
    const out: OfferingVariant[] = [];
    for (const variantId of product.variantIds) {
      const v = this.state.variants[variantId];
      if (v) out.push(this.toOfferingVariant(v));
    }
    return out;
  }

  async fetchVariant(variantId: string): Promise<OfferingVariant | null> {
    this.ensureLoaded();
    const v = this.state.variants[variantId];
    return v ? this.toOfferingVariant(v) : null;
  }

  async validateCoupon(code: string, _variantId?: string): Promise<ProviderCouponValidation> {
    this.ensureLoaded();
    const trimmed = (code || '').trim();
    if (!trimmed) return { valid: false, reason: 'empty code' };
    const coupon = this.state.coupons[trimmed];
    if (!coupon) return { valid: false, reason: 'not found' };
    if (coupon.expiresAt && Date.parse(coupon.expiresAt) < Date.now()) {
      return { valid: false, reason: 'expired' };
    }
    if (typeof coupon.maxUses === 'number' && coupon.usedCount >= coupon.maxUses) {
      return { valid: false, reason: 'usage limit reached' };
    }
    const effectText = typeof coupon.percentOff === 'number'
      ? `${coupon.percentOff}% off`
      : typeof coupon.extraDays === 'number'
        ? `+${coupon.extraDays} days`
        : '';
    return {
      valid: true,
      effectText,
      providerCouponId: coupon.code,
    };
  }

  // ============================================================================
  // PURCHASE FLOW
  // ============================================================================

  initiatePurchase(opts: InitiateOpts): Promise<InitiateResult> {
    return this.work.run(PURCHASE_WORK, () => this.initiatePurchaseRun(opts));
  }

  private async initiatePurchaseRun(opts: InitiateOpts): Promise<InitiateResult> {
    this.refuseCall();
    const fault = ownerFault(opts.holder, opts.buyerId);
    if (fault) throw ownerFaultError(fault, opts.holder);
    const kind = parseHolder(opts.holder)!.kind;
    const variant = this.state.variants[opts.variantId];
    if (!variant || !variant.active) {
      throw new Error(`Dummy variant '${opts.variantId}' does not exist or is inactive.`);
    }
    const nowIso = new Date().toISOString();

    // Apply coupon mechanically. percentOff is cosmetic for Dummy; extraDays
    // extends the subscription. `consume` runs only for valid coupons.
    let extraDays = 0;
    if (opts.couponCode) {
      const v = await this.validateCoupon(opts.couponCode, opts.variantId);
      if (!v.valid) throw new Error(`Coupon invalid: ${v.reason || 'not accepted'}`);
      const coupon = this.state.coupons[opts.couponCode.trim()];
      if (coupon?.extraDays) extraDays = coupon.extraDays;
      if (coupon) coupon.usedCount = (coupon.usedCount || 0) + 1;
    }

    const totalDays = variant.durationDays === null ? null : variant.durationDays + extraDays;
    const endDate = totalDays === null
      ? null
      : new Date(Date.now() + totalDays * DAY_MS).toISOString();

    // Auto-renew: lifetime never renews. Otherwise honor caller intent.
    const autoRenew = endDate === null
      ? false
      : (typeof opts.autoRenew === 'boolean' ? opts.autoRenew : true);

    // Caller may request the new sub starts paused (stacking onto a higher-
    // priority sub). The provider freezes ticking; PremiumManager treats it
    // as paused and queues it.
    const startsPaused = opts.startPausedUntil !== undefined;

    const providerSubId = `dummy_${this.state.nextId++}`;
    const record: DummyRecord = {
      providerSubId,
      holder: opts.holder as HolderKey,
      buyerId: opts.buyerId as string,
      tierId: opts.tierId,
      offeringId: opts.offeringId,
      variantId: opts.variantId,
      durationDays: totalDays,
      startDate: nowIso,
      endDate,
      autoRenew,
      status: startsPaused ? 'paused' : 'active',
      paused: startsPaused ? true : undefined,
      pausedAt: startsPaused ? nowIso : undefined,
      resumesAt: startsPaused ? (opts.startPausedUntil ?? null) : undefined,
      couponCode: opts.couponCode,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.subscriptions[providerSubId] = record;
    const op = this.save();
    // A held save on JSON has no outcome to wait for, and premium must not install what only this cache holds.
    if (op !== null && op.outcome === null && this.saveHeld) throw unconfirmedError(heldReason(this.heldCause), kind);
    await this.settled(op, kind);

    return {
      providerSubId,
      state: this.stateFrom(record),
      variantSnapshot: this.toOfferingVariant(variant),
    };
  }

  // ============================================================================
  // LIFECYCLE
  // ============================================================================

  async cancelSubscription(providerSubId: string, immediately?: boolean): Promise<ProviderSubscriptionState> {
    this.refuseCall();
    const r = this.state.subscriptions[providerSubId];
    if (!r) throw notFound(providerSubId);
    if (immediately) {
      r.status = 'expired';
      r.paused = false;
    }
    r.autoRenew = false;
    r.updatedAt = new Date().toISOString();
    await this.settled(this.save(), null);
    return this.stateFrom(r);
  }

  async reactivateSubscription(providerSubId: string): Promise<ProviderSubscriptionState> {
    this.refuseCall();
    const r = this.state.subscriptions[providerSubId];
    if (!r) throw notFound(providerSubId);
    if (r.status !== 'active') throw new Error(`Dummy subscription '${providerSubId}' is ${r.status}, so it was not reactivated.`);
    if (r.endDate !== null && Date.parse(r.endDate) <= Date.now()) {
      throw new Error(`Dummy subscription '${providerSubId}' is past its end date, so it was not reactivated.`);
    }
    r.autoRenew = true;
    r.updatedAt = new Date().toISOString();
    await this.settled(this.save(), null);
    return this.stateFrom(r);
  }

  async pauseSubscription(providerSubId: string, resumesAt: string | null): Promise<ProviderSubscriptionState> {
    this.refuseCall();
    const r = this.state.subscriptions[providerSubId];
    if (!r) throw notFound(providerSubId);
    if (r.paused) throw new Error(`Dummy subscription '${providerSubId}' is already paused, so it was not paused.`);
    if (r.status !== 'active') throw new Error(`Dummy subscription '${providerSubId}' is ${r.status}, so it was not paused.`);
    r.paused = true;
    r.pausedAt = new Date().toISOString();
    r.resumesAt = resumesAt;
    r.status = 'paused';
    r.updatedAt = r.pausedAt;
    await this.settled(this.save(), null);
    return this.stateFrom(r);
  }

  async resumeSubscription(providerSubId: string, newEndDate: string | null): Promise<ProviderSubscriptionState> {
    this.refuseCall();
    const r = this.state.subscriptions[providerSubId];
    if (!r) throw notFound(providerSubId);
    if (!r.paused) throw new Error(`Dummy subscription '${providerSubId}' is not paused, so it was not resumed.`);
    const nowIso = new Date().toISOString();
    r.paused = false;
    r.pausedAt = undefined;
    r.resumesAt = undefined;
    r.startDate = nowIso;
    r.endDate = newEndDate;
    r.status = 'active';
    r.updatedAt = nowIso;
    await this.settled(this.save(), null);
    return this.stateFrom(r);
  }

  async migrateSubscriptionPrice(
    providerSubId: string,
    newVariantId: string,
    _prorationBehavior: 'none' | 'create_prorations',
  ): Promise<ProviderSubscriptionState> {
    this.refuseCall();
    const r = this.state.subscriptions[providerSubId];
    if (!r) throw notFound(providerSubId);
    const variant = this.state.variants[newVariantId];
    if (!variant || !variant.active) {
      throw new Error(`Dummy variant '${newVariantId}' does not exist or is inactive.`);
    }
    // Decision 86: a record already on the variant changes nothing; the no-change save lands behind any earlier op.
    if (r.variantId !== newVariantId) {
      r.variantId = newVariantId;
      r.durationDays = variant.durationDays;
      // Reset endDate based on new duration (start of "next cycle" semantics).
      r.endDate = variant.durationDays === null
        ? null
        : new Date(Date.now() + variant.durationDays * DAY_MS).toISOString();
      r.startDate = new Date().toISOString();
      r.updatedAt = r.startDate;
    }
    await this.settled(this.save(), null);
    return this.stateFrom(r);
  }

  async getSubscriptionState(providerSubId: string): Promise<ProviderSubscriptionState | null> {
    this.ensureLoaded();
    const r = this.state.subscriptions[providerSubId];
    return r ? this.stateFrom(r) : null;
  }

  async listSubscriptionsFor(holder: HolderKey): Promise<ProviderSubscriptionRef[]> {
    if (!parseHolder(holder)) return [];
    this.ensureLoaded();
    const liveStatuses = new Set(['active', 'paused']);
    const out: ProviderSubscriptionRef[] = [];
    for (const r of Object.values(this.state.subscriptions)) {
      if (r.holder !== holder) continue;
      if (!liveStatuses.has(r.status)) continue;
      const variant = this.state.variants[r.variantId];
      const amountLabel = variant ? `${(variant.amount / 100).toFixed(2)} ${variant.currency}` : '';
      const periodLabel = variant?.durationDays == null
        ? 'one-time'
        : `every ${variant.durationDays} days`;
      out.push({
        providerSubId: r.providerSubId,
        state: this.stateFrom(r),
        metadata: {
          holder,
          buyerId: r.buyerId,
          tierId: r.tierId,
          offeringId: r.offeringId,
          variantId: r.variantId,
          couponCode: r.couponCode,
        },
        display: {
          amountLabel,
          periodLabel,
          statusLabel: r.paused ? 'paused' : r.status,
        },
      });
    }
    return out;
  }

  // ============================================================================
  // TICK
  // ============================================================================

  /** Arms the tick before any load: each tick loads first, so a state that cannot be read now still ticks once it can. */
  start(): void {
    if (this.tickTimer || this.stopped) return;
    this.tickTimer = setInterval(() => {
      if (!isMaintenanceGateClosed()) this.tick();
    }, 60_000);
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  /** The registry replaced or dropped this provider: it takes no more writer-lock takes, stop steps or retries. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.clearRetry();
    liveProviders.delete(this);
    unregisterCacheStop(this);
    this.offApplied?.();
    this.offApplied = null;
  }

  /** Decision 94's view of a record, compared field by field with premium's answer. */
  private viewOf(r: DummyRecord): SubscriptionView {
    return {
      status: r.paused ? 'paused' : (r.status as SubscriptionView['status']),
      endDate: r.endDate,
      autoRenew: r.autoRenew,
      variantId: r.variantId,
      resumesAt: r.paused ? (r.resumesAt ?? null) : null,
    };
  }

  /** The fields of premium's answer that differ from the record's view, each with the record's value and premium's. */
  private differences(r: DummyRecord, answer: SubscriptionView): Array<{ field: string; was: unknown; now: unknown }> {
    const view = this.viewOf(r);
    const out: Array<{ field: string; was: unknown; now: unknown }> = [];
    for (const field of VIEW_FIELDS) {
      if (answer[field] === undefined) continue;
      if (view[field] !== answer[field]) out.push({ field, was: view[field], now: answer[field] });
    }
    return out;
  }

  /** Decision 94's write from premium's answer: the slot's state, dates and variant; no event. */
  private writeFromAnswer(r: DummyRecord, a: SubscriptionView, nowIso: string): void {
    r.status = a.status;
    if (a.status === 'paused') {
      if (!r.paused) r.pausedAt = nowIso;
      r.paused = true;
      r.resumesAt = a.resumesAt;
    } else {
      r.paused = false;
      delete r.pausedAt;
      delete r.resumesAt;
    }
    r.endDate = a.endDate;
    r.autoRenew = a.autoRenew;
    if (a.variantId !== undefined && a.variantId !== r.variantId) {
      r.variantId = a.variantId;
      const variant = this.state.variants[a.variantId];
      if (variant) r.durationDays = variant.durationDays;
    }
    r.updatedAt = nowIso;
  }

  /**
   * The minute's run (decisions 94, 96, 102 and 110), when no op of state.json is open in this process, no save of it
   * is held and premium's reader is ready: (1) each record premium holds that differs from premium's copy at two runs
   * with the same updatedAt and answer is written to that copy; (2) every other record that agrees, or that premium
   * does not hold, is renewed or expired when its end passed; (3) one save carries what changed and the walk's events
   * as one batch, on a Postgres bot checked against the premium sha step 1 read. Otherwise it does nothing and forgets
   * what it saw.
   */
  private tick(): void {
    this.ensureLoaded();
    if (this.unreadable !== null) {
      this.seen.clear();
      console.error(`[DummyProvider] Skipped the tick: ${STATE_FILE} cannot be read (${this.unreadable})`);
      return;
    }
    if (this.stopped) return;
    const registry = getPaymentRegistry();
    if (this.openSaves > 0 || this.saveHeld || !registry.subscriptionReaderReady()) {
      this.seen.clear();
      return;
    }
    const premiumSha = registry.subscriptionReaderSha();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const records = Object.values(this.state.subscriptions);

    const seen = new Map<string, { updatedAt: string; answer: string }>();
    const differing = new Set<string>();
    const written: Array<{ id: string; parts: string }> = [];
    for (const r of records) {
      const answer = registry.readSubscription(this.id, r.holder, r.providerSubId);
      if (!answer) continue;
      const diff = this.differences(r, answer);
      if (diff.length === 0) continue;
      const text = JSON.stringify(answer);
      const before = this.seen.get(r.providerSubId);
      if (before && before.updatedAt === r.updatedAt && before.answer === text) {
        written.push({ id: r.providerSubId, parts: diff.map(d => `${d.field} was ${fieldWords(d.field, d.was)}, now ${fieldWords(d.field, d.now)}`).join('; ') });
        this.writeFromAnswer(r, answer, nowIso);
        continue;
      }
      seen.set(r.providerSubId, { updatedAt: r.updatedAt, answer: text });
      differing.add(r.providerSubId);
    }
    this.seen = seen;

    const events: WalkEvent[] = [];
    for (const r of records) {
      if (differing.has(r.providerSubId)) continue;
      if (r.status !== 'active') continue;
      if (r.paused) continue;
      if (r.endDate === null) continue;
      if (Date.parse(r.endDate) > now) continue;

      if (r.autoRenew && r.durationDays !== null) {
        const base = Date.parse(r.endDate);
        r.endDate = new Date(base + r.durationDays * DAY_MS).toISOString();
        r.updatedAt = nowIso;
        events.push({ type: 'subscription.renewed', providerId: this.id, providerSubId: r.providerSubId, holder: r.holder, state: this.stateFrom(r) });
      } else {
        r.status = 'expired';
        r.updatedAt = nowIso;
        events.push({ type: 'subscription.expired', providerId: this.id, providerSubId: r.providerSubId, holder: r.holder, state: this.stateFrom(r) });
      }
    }
    if (written.length === 0 && events.length === 0) return;

    const carry = newCarry();
    if (events.length > 0) this.emitWalk({ premiumSha, events }, { carry });
    const op = this.save({ carry, tick: { premiumSha } });
    if (op === null || written.length === 0) return;
    const logWritten = () => {
      for (const w of written) {
        console.log(`[DummyProvider] Subscription ${w.id} now matches the bot's copy (${w.parts}); they differed at two checks a minute apart`);
      }
    };
    if (op.outcome === null) {
      logWritten();
      return;
    }
    void op.outcome.then(outcome => {
      if (outcome === 'landed') logWritten();
    });
  }

  /**
   * The walk's events as one item (decision 110), the Dummy provider's only caller of the registry's walk batch: it goes
   * out once the op of the save that takes the carry landed; dropped, each event is logged in walk order (T16).
   */
  private emitWalk(batch: WalkBatch, link: { carry: Carry }): void {
    link.carry.items.push(makeItem({
      kind: 'event',
      id: randomUUID(),
      owner: this,
      run: () => getPaymentRegistry().emitWalkBatch(batch),
      drop: how => {
        for (const event of batch.events) {
          console.warn(how.kind === 'refused'
            ? `[DummyProvider] The ${event.type} event for subscription ${event.providerSubId} was not sent: the change was not saved (${how.words})`
            : how.kind === 'unconfirmed'
              ? `[DummyProvider] The ${event.type} event for subscription ${event.providerSubId} was not sent: can't confirm that the change was saved (the database's answer was lost)`
              : `[DummyProvider] The ${event.type} event for subscription ${event.providerSubId} was not sent: ${how.words}`);
        }
      },
    }));
  }

  // ============================================================================
  // ADMIN BACKDOORS (used by the Dummy admin UI in Stage 2)
  // ============================================================================

  /** All variants the host has registered. */
  adminListVariants(): OfferingVariant[] {
    this.ensureLoaded();
    return Object.values(this.state.variants).map(v => this.toOfferingVariant(v));
  }

  /** Create or replace a variant. */
  adminSetVariant(variant: DummyVariant): void {
    if (this.refusedAtEntry()) return;
    this.state.variants[variant.variantId] = variant;
    this.save();
  }

  adminDeleteVariant(variantId: string): boolean {
    if (this.refusedAtEntry()) return false;
    if (!this.state.variants[variantId]) return false;
    delete this.state.variants[variantId];
    // Also strip from any product membership.
    for (const product of Object.values(this.state.products)) {
      product.variantIds = product.variantIds.filter(id => id !== variantId);
    }
    this.save();
    return true;
  }

  adminListProducts(): DummyProduct[] {
    this.ensureLoaded();
    return Object.values(this.state.products);
  }

  adminSetProduct(product: DummyProduct): void {
    if (this.refusedAtEntry()) return;
    this.state.products[product.productId] = product;
    this.save();
  }

  adminDeleteProduct(productId: string): boolean {
    if (this.refusedAtEntry()) return false;
    if (!this.state.products[productId]) return false;
    delete this.state.products[productId];
    this.save();
    return true;
  }

  adminListCoupons(): DummyCoupon[] {
    this.ensureLoaded();
    return Object.values(this.state.coupons);
  }

  adminSetCoupon(coupon: DummyCoupon): boolean {
    if (this.refusedAtEntry()) return false;
    if (!coupon.code || coupon.code.trim() === '') return false;
    const hasPercent = typeof coupon.percentOff === 'number' && coupon.percentOff > 0;
    const hasDays = typeof coupon.extraDays === 'number' && coupon.extraDays > 0;
    if (hasPercent === hasDays) return false; // XOR
    if (hasPercent && (coupon.percentOff! < 1 || coupon.percentOff! > 100)) return false;
    if (hasDays && coupon.extraDays! < 1) return false;
    if (coupon.maxUses !== undefined && (typeof coupon.maxUses !== 'number' || coupon.maxUses < 1)) return false;
    if (coupon.expiresAt !== undefined && isNaN(Date.parse(coupon.expiresAt))) return false;

    const existing = this.state.coupons[coupon.code];
    this.state.coupons[coupon.code] = {
      ...coupon,
      usedCount: existing?.usedCount ?? 0,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.save();
    return true;
  }

  adminDeleteCoupon(code: string): boolean {
    if (this.refusedAtEntry()) return false;
    if (!this.state.coupons[code]) return false;
    delete this.state.coupons[code];
    this.save();
    return true;
  }
}
