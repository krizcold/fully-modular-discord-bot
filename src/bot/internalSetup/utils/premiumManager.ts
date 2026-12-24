/**
 * Premium Manager - unified single-active-slot subscription model.
 *
 * Each holder (a server or a user, keyed guild:<id> or user:<id>) has at most
 * one ACTIVE subscription. Everything else lives in a single priority-sorted
 * PAUSED queue. Subscriptions of either source (manual or paid) coexist in the
 * same data structure.
 *
 *     subscriptions[holder] = {
 *       active?: Subscription,
 *       paused: Subscription[],   // priority desc; manual wins ties
 *     }
 *
 * Insertion rules (new sub arriving):
 *   higher priority    -> active pauses, incoming becomes active
 *   same priority + manual incoming -> active pauses, manual replaces (manual wins ties)
 *   same priority + paid incoming   -> reject
 *   lower priority     -> incoming inserts into paused queue at correct position
 *
 * On active expiry / cancel: pop highest-priority paused, resume (provider
 * resumeSubscription for paid, fresh dates for manual), install as active.
 * Repeat if popped is itself past its endDate.
 *
 * Provider as source of truth: PremiumManager caches paid subscription state;
 * provider events drive cache updates. Coupon validation is delegated to the
 * provider (no global coupon registry; Dummy owns its own coupons).
 *
 * Files:
 *   /data/global/premium-tiers.json        - PremiumConfig
 *   /data/global/premium-tiers.audit.jsonl - append-only audit log
 *   /data/global/premium-tiers.events.jsonl - provider events the bot kept while premium-tiers.json
 *                                           could not be read, until eventsApplied covers them
 */

import fs from 'fs';
import * as crypto from 'crypto';
import { dataPath } from '../../../utils/dataRoot';
import {
  addAfterDrainStep,
  addFinalStopStep,
  addHeldSaver,
  appendDataTracked,
  DataBackendUnavailableError,
  deleteDataTracked,
  isStopping,
  onSharedApplied,
  onWriterTake,
  readRawStrict,
  removeHeldSaver,
  saveDataTracked,
  sharedWritesClosedLost,
  type HeldSaver,
} from './dataManager';
import { confirmFile, enqueueAppend, fileTicket, fileTicketFailure, fileTicketState, type FileTicket } from './dataBackends/fileBackend';
import { syncWords } from './folderChain';
import type { ModuleManifest } from '../../types/moduleTypes';
import { doesNotSellText, holderFromWire, holderWords, isDiscordId, notHolderText, parseHolder, userHolder, type HolderKey, type HolderKind } from './premiumHolder';
import type { FollowAnswer, InitiateOpts, PaymentProvider } from './payment/paymentTypes';
import {
  currentLedger,
  isPaymentLedger,
  landed,
  markRetried,
  outsideLedgers,
  paymentOpOf,
  recordRefusal,
  recordTicket,
  runSealed,
  type LedgerCause,
  type WriteLedger,
} from './dataBackends/writeLedger';
import { checkWriterLock, deposedHolder, onDeposed, writerLockDepth } from './writerLock';
import { truthText } from './dataBackends/replyGate';
import type { NotificationPayload, NotificationType, NotifyOutcome } from './subscriptionNotifier';
import type { HardLimitOverride } from '../../types/settingsTypes';
import {
  loadGlobalModuleConfig,
  saveGlobalModuleConfig,
  type GlobalModuleConfig,
} from './settings/settingsStorage';
import { getPaymentRegistry } from './payment/paymentRegistry';
import { resolveDataBackend } from '../../../utils/envLoader';
import { rowBackend, rowCommitOwed, rowOutcome, rowTicketState, shaOf, type RowTicket } from './sharedStore';
import { appendLine, carryLines, deleteLines, JOURNAL_KEY, readJournal, readLines } from './sharedLines';
import { refreshShared, setSharedLinesPassStep } from './sharedMirror';
import { processId } from '../fleet/processId';
import { getNodeId } from '../fleet/nodeIdentity';
import { getNodeName } from '../fleet/nodeName';
import {
  dropItems,
  failItems,
  forgetItems,
  itemsSettled,
  landItems,
  makeItem,
  newCarry,
  openItemsOf,
  runItems,
  type Carry,
  type Item,
  type ItemSink,
  type Link,
  type SaveOp,
  type SaveOutcome,
} from './premiumItems';
import { dispatchPremiumNotification } from './premiumNotifications';
import { isMaintenanceBoot, isMaintenanceGateClosed, MaintenanceRefusal, orderRefusesGlobalWrite, runHeldResave } from './maintenanceGate';
import { OpenWork } from './openWork';
import type {
  ProviderSubscriptionState,
  SubscriptionView,
  WalkBatch,
  ProviderEvent,
  InitiateResult,
  ProviderSubscriptionRef,
  ProviderLink,
  OfferingVariant,
  ProviderCouponValidation,
} from './payment/paymentTypes';

/**
 * How the exit names a line's fate (NB13 C7, D3): 'unconfirmed' only when its bytes are whole in the file and the
 * disk did not confirm their sync; a range a cut try left reads as 'written', which says the line was being written,
 * as does a row op whose COMMIT may have landed.
 */
function exitFate(ticket: FileTicket | RowTicket | undefined): 'landed' | 'unconfirmed' | 'written' | 'open' {
  if (!ticket) return 'open';
  if (ticket.kind === 'row') {
    const row = rowTicketState(ticket);
    if (row === 'landed' || row === 'unconfirmed') return row;
    return rowCommitOwed(ticket) ? 'written' : 'open';
  }
  const state = fileTicketState(ticket);
  return state === 'unconfirmed' && fileTicketFailure(ticket)?.cut ? 'written' : state;
}

/** The sync clause of a line whose failed range carries a folder sync kind (NB19 T23); null for a failed file fsync. */
function chainWhy(ticket: FileTicket | RowTicket | undefined): string | null {
  if (!ticket || ticket.kind !== 'file') return null;
  const failure = fileTicketFailure(ticket);
  return failure?.kind ? syncWords(failure.kind, failure.dir!, failure.errno ?? 'no error code').why : null;
}

// ============================================================================
// TYPES
// ============================================================================

/** A buyable / acquirable option on a tier. Provider-agnostic. */
export interface TierOffering {
  /** Unique id within the tier. */
  id: string;
  /** Display label e.g. "Standard", "Pro Bundle". */
  label: string;
  /** Optional marketing copy shown on the subscribe card. */
  description?: string;
  /** Optional display icon. */
  icon?: string;
  /**
   * Provider routings for this offering. Each link picks its own mode (Price
   * vs Product) and config independently.
   */
  providerLinks: ProviderLink[];
  /**
   * When true, every purchase on this offering auto-renews (Subscribe UI
   * hides the one-time opt-out and the backend ignores autoRenewOptOut).
   * No effect on lifetime variants.
   */
  forceAutoRenew?: boolean;
  /**
   * Which provider's data is treated as canonical for cross-provider price
   * validation. Set when the admin wires their first real provider; other
   * real providers must match its prices or get auto-disabled.
   */
  primaryProviderId?: string;
}

/** Host-activated payment provider; missing entry = unavailable system-wide. */
export interface ActivatedProvider {
  /** When true, newly created offerings toggle this provider on by default. */
  defaultEnabled: boolean;
}

/** Individual tier definition. */
export interface PremiumTier {
  displayName: string;
  /** Higher = more premium; Free is always 0. */
  priority: number;
  /** Module-specific setting overrides: overrides[moduleName][settingKey] = value. */
  overrides: Record<string, Record<string, any>>;
  /** Offerings that acquire this tier. Free tier must be empty. */
  offerings: TierOffering[];
  /** Present only on a tier users hold; a tier without it is a server tier. */
  kind?: 'user';
}

export function tierKind(tier: { kind?: unknown } | null | undefined): HolderKind {
  return tier?.kind === 'user' ? 'user' : 'guild';
}

export type SubscriptionSource = 'manual' | 'paid';
export type SubscriptionStatus = 'active' | 'paused' | 'expired';

/**
 * Snapshot of variant + tier + offering metadata at sign-up time. Frozen on
 * the Subscription so we keep clean display continuity even if the offering
 * is renamed, the tier is renamed, or either is deleted later.
 */
export interface PurchasedSnapshot {
  offeringLabel: string;
  variantLabel: string;
  amount: number;
  currency: string;
  durationDays: number | null;
  trialDays?: number;
  tierDisplayName: string;
  tierPriority: number;
  purchasedAt: string;
}

/** A subscription instance tying a holder to a tier. */
export interface Subscription {
  /** Unique local id for queue management; survives across saves. */
  id: string;
  tierId: string;
  source: SubscriptionSource;

  // Paid only:
  offeringId?: string;
  /** Wire-level identifier picked at sign-up (Stripe Price ID, PayPal Plan ID, ...). */
  variantId?: string;
  providerId?: string;
  providerSubId?: string;
  providerMeta?: Record<string, any>;
  purchasedSnapshot?: PurchasedSnapshot;
  /** The Discord id of the user who paid; never on a manual grant. */
  buyerId?: string;

  // Lifecycle:
  startDate: string;
  endDate: string | null;
  autoRenew: boolean;
  status: SubscriptionStatus;

  // Pause bookkeeping (status === 'paused'):
  pausedAt?: string;
  /** Frozen remaining time in days; null = lifetime (still null on resume). */
  remainingDaysAtPause?: number | null;
  /** Best-guess ISO when this paused entry will resume (when the higher-priority sub above ends). */
  resumesAtHint?: string;

  /** Provider-side coupon code used at sign-up. */
  couponCode?: string;

  // Manual only:
  notes?: string;
  /** Admin user id who granted (audit metadata). */
  grantedBy?: string;

  createdAt: string;
  updatedAt: string;
}

/** One holder's subscription record. */
export interface HolderSubscriptions {
  /** Currently-effective subscription. At most one. */
  active?: Subscription;
  /** Priority desc; manual wins ties at equal priority. */
  paused: Subscription[];
  /**
   * A server's record only. Optional fallback Discord channel id for subscription notifications when
   * the bot can't DM the guild owner (DMs disabled, owner left guild, etc.).
   * Default is the guild's system channel; admins override here. Empty / unset
   * means "use system channel; if that's missing, log silently."
   */
  notificationsChannelId?: string;
}

/** A provider account linked to a holder, and the Discord user who linked it. */
export interface AccountLink {
  holder: HolderKey;
  buyerId: string;
}

/** Editable restriction messages shown when tier-gating blocks something. */
export interface PremiumMessages {
  moduleBlocked: string;
  commandBlocked: string;
  panelBlocked: string;
  /**
   * Label on the "go upgrade" button appended to a server gate's blocked response when
   * `WEBUI_BASE_URL` is set (never to the user gate's). The button links to the guild's subscription
   * page. When `WEBUI_BASE_URL` is missing the button is omitted entirely
   * (the rest of the message still shows).
   */
  upgradeButtonLabel: string;
  /** Sent when a module's user gate refuses the acting user; never empty, as it is the reply's only content. */
  userBlocked: string;
}

export const EMPTY_USER_BLOCKED = 'The user gate message cannot be empty: Discord sends no empty reply.';

/** True for a userBlocked text the gate cannot send. */
export function emptyUserBlocked(partial: { userBlocked?: unknown }): boolean {
  return 'userBlocked' in partial && (typeof partial.userBlocked !== 'string' || partial.userBlocked.trim() === '');
}

/**
 * A scheduled price/variant migration. Host announces "subscribers on
 * variant X move to variant Y on DATE"; each affected guild owner gets a
 * DM to accept or decline. On `effectiveDate` the scheduler walks
 * decisions:
 *   - accepted -> provider.migrateSubscriptionPrice(target)
 *   - declined -> provider.cancelSubscription(soft) so the user rides
 *                 out their period and leaves
 *   - pending  -> apply host silence policy (cancel | continue)
 */
export type MigrationDecisionStatus = 'pending' | 'accepted' | 'declined' | 'silent-applied';
export type MigrationOutcome = 'migrated' | 'cancelled' | 'continued' | 'failed' | 'skipped';

export interface MigrationHolderDecision {
  holder: HolderKey;
  /** Local Subscription.id at scheduling time. The actual sub may change
   * before effectiveDate (cancel, swap), in which case apply skips. */
  subscriptionId: string;
  /** providerSubId snapshot at scheduling time, for the provider call. */
  providerSubId: string;
  decision: MigrationDecisionStatus;
  decidedAt?: string;
  notifiedAt?: string;
  appliedAt?: string;
  outcome?: MigrationOutcome;
  /** Free-form note: "user already cancelled", "provider returned 422", etc. */
  outcomeNote?: string;
}

export interface Migration {
  id: string;
  providerId: string;
  sourceTierId: string;
  sourceOfferingId: string;
  sourceVariantId: string;
  targetTierId: string;
  targetOfferingId: string;
  targetVariantId: string;
  /** ISO timestamp when the scheduler will apply decisions. Only a future
   * date is required; no notice period is enforced. */
  effectiveDate: string;
  /** Free-form announcement copy admins write, shown in subscriber DMs. */
  message: string;
  scheduledAt: string;
  scheduledBy: string;
  status: 'pending' | 'applied' | 'cancelled';
  decisions: MigrationHolderDecision[];
  appliedAt?: string;
}

/** Premium tiers configuration (no global coupons in the new model). */
export interface PremiumConfig {
  tiers: Record<string, PremiumTier>;
  subscriptions: Record<HolderKey, HolderSubscriptions>;
  messages: PremiumMessages;
  /**
   * Anti-duplicate registry for providers that link an external account.
   * providerAccountLinks[providerId][externalAccountId] = { holder, buyerId }.
   */
  providerAccountLinks: Record<string, Record<string, AccountLink>>;
  activatedProviders: Record<string, ActivatedProvider>;
  /** Scheduled price/variant migrations (Stage 5). Pending entries get
   * applied by the scheduler when their effectiveDate passes. */
  migrations: Migration[];
  /**
   * What to do for subscribers who never accept or decline a migration by
   * its effective date. 'cancel' (default, pro-consumer) sets
   * cancel_at_period_end so they ride out and leave. 'continue' applies
   * the migration anyway - host accepts the "silence as consent"
   * compliance burden. Toggleable in the admin UI with a confirmation.
   */
  migrationSilencePolicy: 'cancel' | 'continue';
  /** Per writer of premium-tiers.events.jsonl, the highest line number whose event this file holds. */
  eventsApplied?: Record<string, number>;
}

// ============================================================================
// AUDIT LOG
// ============================================================================

/** A single append-only audit event. */
export interface AuditEntry {
  timestamp: string;
  /** Always 'admin' for now (single-user admin auth); per-user when admin accounts land. */
  actor: string;
  action:
    | 'tier.create' | 'tier.update' | 'tier.delete'
    | 'offering.create' | 'offering.update' | 'offering.delete'
    | 'provider.activation.set'
    | 'subscription.grant.manual' | 'subscription.revoke.manual' | 'subscription.extend.manual'
    | 'subscription.install.paid' | 'subscription.cancel.paid' | 'subscription.reactivate.paid'
    | 'subscription.expire.paid' | 'subscription.pause' | 'subscription.resume'
    | 'subscription.adopt.orphan' | 'subscription.cancel.orphan'
    | 'message.update'
    | 'migration.scheduled' | 'migration.cancelled' | 'migration.decision'
    | 'migration.applied' | 'migration.silence-policy.set';
  tierId?: string;
  offeringId?: string;
  providerId?: string;
  subscriptionId?: string;
  holder?: HolderKey;
  migrationId?: string;
  before?: any;
  after?: any;
  metadata?: Record<string, any>;
}

// ============================================================================
// DEFAULTS
// ============================================================================

export const DEFAULT_MESSAGES: PremiumMessages = {
  moduleBlocked: ':no_entry_sign: This module is not available for your server\'s current tier.',
  commandBlocked: ':no_entry_sign: This command is not available for your server\'s current tier.',
  panelBlocked: ':no_entry_sign: This module is not available for your server\'s current tier.',
  upgradeButtonLabel: 'Upgrade your tier',
  userBlocked: ':no_entry_sign: This is not available for your personal subscription tier.',
};

const DEFAULT_CONFIG: PremiumConfig = {
  tiers: {
    free: {
      displayName: 'Free',
      priority: 0,
      overrides: {},
      offerings: [],
    },
  },
  subscriptions: {},
  messages: { ...DEFAULT_MESSAGES },
  providerAccountLinks: {},
  activatedProviders: {},
  migrations: [],
  migrationSilencePolicy: 'cancel',
};

const CONFIG_PATH = dataPath('global', 'premium-tiers.json');
const AUDIT_PATH = dataPath('global', 'premium-tiers.audit.jsonl');
const DAY_MS = 24 * 60 * 60 * 1000;

let instance: PremiumManager | null = null;

// ============================================================================
// HELPERS
// ============================================================================

/** Whether an offering's provider link sells the variant: an entry of its prices, or an active variant of its product. */
function linkSells(link: ProviderLink | undefined, variantId: string | undefined): boolean {
  if (!link || !variantId) return false;
  return link.mode === 'product'
    ? (link.cache?.variants ?? []).some(v => v.variantId === variantId && v.active)
    : (link.priceConfig?.entries ?? []).some(e => e.variantId === variantId);
}

/** Generate a stable local id for a Subscription record. */
function newSubscriptionId(): string {
  return crypto.randomUUID();
}

/**
 * Permissive read-time normalization of a ProviderLink. Drops obviously
 * malformed entries and clamps mode/config to the discriminator. Disk format
 * may carry partial data after admin saves; this keeps the in-memory shape
 * sane.
 */
function normalizeProviderLink(raw: any): ProviderLink | null {
  if (!raw || typeof raw !== 'object' || typeof raw.providerId !== 'string') return null;
  const providerId = raw.providerId;
  const enabled = !!raw.enabled;
  const mode: 'price' | 'product' = raw.mode === 'product' ? 'product' : 'price';
  const link: ProviderLink = { providerId, enabled, mode };

  if (mode === 'price') {
    const entries = Array.isArray(raw.priceConfig?.entries)
      ? raw.priceConfig.entries
          .filter((e: any) => e && typeof e.variantId === 'string')
          .map((e: any) => ({
            variantId: e.variantId,
            ...(typeof e.labelOverride === 'string' && e.labelOverride !== '' ? { labelOverride: e.labelOverride } : {}),
          }))
      : [];
    link.priceConfig = { entries };
  } else {
    link.productConfig = {
      productId: typeof raw.productConfig?.productId === 'string' ? raw.productConfig.productId : '',
      ...(raw.productConfig?.useProviderHostedPicker ? { useProviderHostedPicker: true } : {}),
    };
  }

  if (raw.cache && typeof raw.cache === 'object') {
    const variants = Array.isArray(raw.cache.variants)
      ? raw.cache.variants.filter((v: any) => v && typeof v.variantId === 'string')
      : [];
    link.cache = {
      syncedAt: typeof raw.cache.syncedAt === 'string' ? raw.cache.syncedAt : '',
      variants,
      ...(typeof raw.cache.productLabel === 'string' ? { productLabel: raw.cache.productLabel } : {}),
      ...(typeof raw.cache.productDescription === 'string' ? { productDescription: raw.cache.productDescription } : {}),
    };
  }
  return link;
}

/**
 * Normalize a TierOffering coming off disk. Drops malformed providerLinks
 * entries; keeps the minimal valid shape so tsc + the resolver don't crash.
 */
function normalizeOffering(raw: any): TierOffering {
  const providerLinks: ProviderLink[] = [];
  if (Array.isArray(raw.providerLinks)) {
    for (const r of raw.providerLinks) {
      const link = normalizeProviderLink(r);
      if (link) providerLinks.push(link);
    }
  }
  // primaryProviderId only stays if it points to an enabled link.
  let primaryProviderId: string | undefined;
  if (typeof raw.primaryProviderId === 'string' && raw.primaryProviderId !== '') {
    if (providerLinks.some(l => l.providerId === raw.primaryProviderId && l.enabled)) {
      primaryProviderId = raw.primaryProviderId;
    }
  }
  return {
    id: raw.id,
    label: raw.label,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    icon: typeof raw.icon === 'string' ? raw.icon : undefined,
    providerLinks,
    forceAutoRenew: !!raw.forceAutoRenew,
    primaryProviderId,
  };
}

/**
 * Normalize a Subscription coming off disk. Backfills `id` for old records,
 * coerces status to the new three-value enum, and ensures the HolderSubscriptions
 * shape (active + paused: []).
 */
function normalizeSubscription(raw: any): Subscription | null {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.tierId !== 'string') return null;
  const source: SubscriptionSource = raw.source === 'paid' ? 'paid' : 'manual';
  let status: SubscriptionStatus;
  if (raw.status === 'paused') status = 'paused';
  else if (raw.status === 'expired') status = 'expired';
  else status = 'active';
  const sub: Subscription = {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : newSubscriptionId(),
    tierId: raw.tierId,
    source,
    offeringId: typeof raw.offeringId === 'string' ? raw.offeringId : undefined,
    variantId: typeof raw.variantId === 'string' ? raw.variantId : undefined,
    providerId: typeof raw.providerId === 'string' ? raw.providerId : undefined,
    providerSubId: typeof raw.providerSubId === 'string' ? raw.providerSubId : undefined,
    providerMeta: raw.providerMeta && typeof raw.providerMeta === 'object' ? raw.providerMeta : undefined,
    purchasedSnapshot: raw.purchasedSnapshot && typeof raw.purchasedSnapshot === 'object' ? raw.purchasedSnapshot : undefined,
    ...(source === 'paid' && isDiscordId(raw.buyerId) ? { buyerId: raw.buyerId } : {}),
    startDate: typeof raw.startDate === 'string' ? raw.startDate : new Date().toISOString(),
    endDate: typeof raw.endDate === 'string' ? raw.endDate : null,
    autoRenew: !!raw.autoRenew,
    status,
    pausedAt: typeof raw.pausedAt === 'string' ? raw.pausedAt : undefined,
    remainingDaysAtPause: typeof raw.remainingDaysAtPause === 'number' || raw.remainingDaysAtPause === null
      ? raw.remainingDaysAtPause
      : undefined,
    resumesAtHint: typeof raw.resumesAtHint === 'string' ? raw.resumesAtHint : undefined,
    couponCode: typeof raw.couponCode === 'string' ? raw.couponCode : undefined,
    notes: typeof raw.notes === 'string' ? raw.notes : undefined,
    grantedBy: typeof raw.grantedBy === 'string' ? raw.grantedBy : undefined,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
  return sub;
}

/** Structural value equality used for redundant-vs-Free checks. */
function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const norm = (arr: any[]) => arr.map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).sort();
    const na = norm(a);
    const nb = norm(b);
    return na.every((v, i) => v === nb[i]);
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(k => deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Free's "effective" module-override as seen by non-Free tiers. When Free
 * disables a module entirely, the only meaningful baseline is "module off";
 * its per-command / per-setting state is moot on a disabled module.
 */
function effectiveFreeModuleOverride(freeMod: Record<string, any> | undefined): Record<string, any> {
  if (!freeMod) return {};
  if (freeMod._moduleEnabled === false) return { _moduleEnabled: false };
  return freeMod;
}

/**
 * Convert a module's `GlobalModuleConfig` (the deployment baseline) into the
 * legacy "Free-tier overrides for this module" shape that the rest of the
 * tier-merge code expects (`{ _moduleEnabled?, _disabledCommands?, _hardLimits?, <key>: value }`).
 *
 * Storage layout changed in the unification rework: the deployment baseline
 * lives in `/data/global/{module}/settings.json` instead of
 * `tiers.free.overrides[module]`. This adapter keeps the existing override
 * merge / prune / sanitize logic working without each caller having to know
 * the storage move.
 */
function freeBaselineFromGlobal(g: GlobalModuleConfig): Record<string, any> {
  const result: Record<string, any> = { ...g.values };
  if (g.moduleEnabled === false) result._moduleEnabled = false;
  if (g.disabledCommands.length > 0) result._disabledCommands = [...g.disabledCommands];
  if (Object.keys(g.hardLimits).length > 0) {
    result._hardLimits = JSON.parse(JSON.stringify(g.hardLimits));
  }
  return result;
}

function moduleOverrideRedundantVsFree(
  tierMod: Record<string, any>,
  freeMod: Record<string, any>,
): boolean {
  const effectiveFree = effectiveFreeModuleOverride(freeMod);
  const keys = Object.keys(tierMod || {});
  if (keys.length === 0) return true;
  for (const key of keys) {
    if (!deepEqual(tierMod[key], effectiveFree[key])) return false;
  }
  return true;
}

// ============================================================================
// MANAGER
// ============================================================================

const JOURNAL_FILE = 'premium-tiers.events.jsonl';
const JOURNAL_PATH = dataPath('global', JOURNAL_FILE);
/** The documents the facade names these files by in a ledger's refusals. */
const PREMIUM_DOC = 'global:/premium-tiers.json';
const AUDIT_DOC = 'global:/premium-tiers.audit.jsonl';
const LOAD_RETRY_MS = 5_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 60_000;
const WATCH_IDLE_MS = 1_000;
const CONFIRM_MS = 8_000;
/** The shared keys of a Postgres bot (NB6 decisions 8 and 40). */
const PREMIUM_KEY = 'global/premium-tiers.json';
const AUDIT_KEY = 'global/premium-tiers.audit.jsonl';
const READ_BOUND_MS = 10_000;
/** The kinds of premium's open work (NX5 ruling G8-14), as a maintenance answer names them. */
const CHANGE_WORK = 'change(s) waiting for a payment provider';
const EVENT_WORK = 'provider event(s) being applied';
const MIGRATION_WORK = 'run(s) of due price migrations';
const NOTICE_WORK = 'member notice(s) not sent and recorded yet';
const SAVE_WORK = 'save(s) of premium-tiers.json waiting for the database';
const REPLAY_WORK = 'replay(s) of kept provider events';
const MARKS_WORK = "replay audit line(s) and journal deletes waiting for the save of the replay's marks";
const RESUME_WORK = 'provider resume call(s)';
/** NB4's liveness test of a journal line's writer (sheets/NB4.md:823). */
const LIVE_SQL = 'SELECT process_id, takeover_seconds, seen_at > now() - make_interval(secs => takeover_seconds) AS live FROM smdb_data.shard_nodes WHERE process_id = ANY($1)';

/** Decision 27's cause words for a refused premium save's items. */
function causeWords(cause: string): string {
  return cause === 'changed-elsewhere' ? 'another machine changed premium-tiers.json (or the Dummy state) at the same time' : cause;
}
/** This process's writer id in the event journal, and the count of the events it journaled. */
let writerId = crypto.randomUUID();
let journalSeq = 0;
let tickersStarted = false;

function defaultConfig(): PremiumConfig {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

/** What a load left out of a stored document because it does not fit this version's shape (sheet P1, section 3). */
interface LeftOut {
  records: number;
  noBuyer: number;
  links: number;
  decisions: number;
}

const leftOutTotal = (leftOut: LeftOut): number => leftOut.records + leftOut.noBuyer + leftOut.links + leftOut.decisions;
const leftOutCounts = (leftOut: LeftOut): string =>
  `${leftOut.records} subscription record(s) not keyed by a holder, ${leftOut.noBuyer} paid subscription(s) with no buyer, ${leftOut.links} provider account link(s), ${leftOut.decisions} price-change decision(s)`;

function normalizeConfig(loaded: Partial<PremiumConfig>, leftOut: LeftOut = { records: 0, noBuyer: 0, links: 0, decisions: 0 }): PremiumConfig {
  const mergedTiers: Record<string, PremiumTier> = {};
  for (const [id, t] of Object.entries(loaded.tiers || {})) {
    const tier = t as any;
    mergedTiers[id] = {
      displayName: tier.displayName,
      priority: tier.priority,
      overrides: tier.overrides || {},
      offerings: (Array.isArray(tier.offerings) ? tier.offerings : []).map(normalizeOffering),
      ...(tier.kind === 'user' ? { kind: 'user' as const } : {}),
    };
  }
  // Force the free tier to exist with correct invariants.
  mergedTiers.free = {
    displayName: mergedTiers.free?.displayName || 'Free',
    priority: 0,
    overrides: mergedTiers.free?.overrides || {},
    offerings: [],
  };

  const subscriptions: Record<HolderKey, HolderSubscriptions> = {};
  for (const [key, raw] of Object.entries(loaded.subscriptions || {})) {
    const parsed = parseHolder(key);
    if (!parsed) {
      leftOut.records += 1;
      continue;
    }
    const r = raw as any;
    // A paid subscription names its buyer, and a user's is paid by that user; one that does not is not loaded.
    const withBuyer = (sub: Subscription | null): Subscription | null => {
      if (!sub || sub.source !== 'paid') return sub;
      if (sub.buyerId !== undefined && (parsed.kind === 'guild' || sub.buyerId === parsed.id)) return sub;
      leftOut.noBuyer += 1;
      return null;
    };
    const active = r?.active ? withBuyer(normalizeSubscription(r.active)) : null;
    const pausedRaw = Array.isArray(r?.paused) ? r.paused : [];
    const paused = pausedRaw
      .map((entry: unknown) => withBuyer(normalizeSubscription(entry)))
      .filter((s: Subscription | null): s is Subscription => !!s);
    const notificationsChannelId = parsed.kind === 'guild' && typeof r?.notificationsChannelId === 'string' && r.notificationsChannelId.length > 0
      ? r.notificationsChannelId
      : undefined;
    if (active || paused.length > 0 || notificationsChannelId) {
      subscriptions[parsed.key] = {
        ...(active ? { active } : {}),
        paused,
        ...(notificationsChannelId ? { notificationsChannelId } : {}),
      };
    }
  }

  const eventsApplied: Record<string, number> = {};
  if (loaded.eventsApplied && typeof loaded.eventsApplied === 'object') {
    for (const [writer, n] of Object.entries(loaded.eventsApplied)) {
      if (typeof n === 'number' && Number.isFinite(n)) eventsApplied[writer] = n;
    }
  }

  const providerAccountLinks: Record<string, Record<string, AccountLink>> = {};
  const storedLinks: unknown = loaded.providerAccountLinks;
  if (storedLinks && typeof storedLinks === 'object') {
    for (const [providerId, accounts] of Object.entries(storedLinks as Record<string, unknown>)) {
      if (!accounts || typeof accounts !== 'object') {
        leftOut.links += 1;
        continue;
      }
      for (const [accountId, raw] of Object.entries(accounts as Record<string, any>)) {
        const holder = raw && typeof raw === 'object' ? parseHolder(raw.holder) : null;
        if (!holder || !isDiscordId(raw.buyerId)) {
          leftOut.links += 1;
          continue;
        }
        (providerAccountLinks[providerId] ??= {})[accountId] = { holder: holder.key, buyerId: raw.buyerId };
      }
    }
  }

  const migrations: Migration[] = (Array.isArray(loaded.migrations) ? loaded.migrations : []).map(migration => {
    const stored: unknown[] = Array.isArray(migration?.decisions) ? migration.decisions : [];
    const decisions = stored.filter((d): d is MigrationHolderDecision => !!d && typeof d === 'object' && parseHolder((d as { holder?: unknown }).holder) !== null);
    leftOut.decisions += stored.length - decisions.length;
    return { ...migration, decisions };
  });

  return {
    tiers: mergedTiers,
    subscriptions,
    messages: { ...DEFAULT_MESSAGES, ...(loaded.messages || {}) },
    providerAccountLinks,
    activatedProviders: loaded.activatedProviders || {},
    migrations,
    migrationSilencePolicy: (loaded.migrationSilencePolicy === 'continue' ? 'continue' : 'cancel'),
    ...(Object.keys(eventsApplied).length > 0 ? { eventsApplied } : {}),
  };
}

export type StopKind = 'stopping' | 'deposed';

export const stopCause = (kind: StopKind): LedgerCause => (kind === 'deposed' ? 'writer-lost' : 'node-stopping');
export const stopWords = (kind: StopKind): string => (kind === 'deposed' ? 'another process took the data files' : 'the bot is stopping');
const lostWords = (kind: StopKind): string => (kind === 'deposed' ? 'lost: another process took the data files' : 'lost with this stop');
const beforeWords = (kind: StopKind): string => (kind === 'deposed' ? 'before another process took the data files' : 'before this stop');
export const isBotProcess = (): boolean => process.env.BOT_PROCESS_ROLE === 'bot';

export function errnoOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.message : String(error);
}

/**
 * A cache the bot process stops at its final stop step and at a deposition (decisions 12 and 20 of NB10); the save run
 * behind a maintenance answer saves what it holds (NX5 ruling G8-9).
 */
export interface StoppableCache {
  finalStop(): void;
  markStopped(kind: StopKind): void;
  logLossesAtExit?(): void;
  resaveHeld?(): void;
  heldFiles?(): string[];
  openWork?(): string | null;
}

const stopTargets = new Set<StoppableCache>();
let processHooksInstalled = false;

export function registerCacheStop(target: StoppableCache): void {
  stopTargets.add(target);
  addFinalStopStep(() => target.finalStop());
  if (target.resaveHeld && target.heldFiles) addHeldSaver(target as HeldSaver);
  if (deposedHolder()) target.markStopped('deposed');
  if (processHooksInstalled) return;
  processHooksInstalled = true;
  onDeposed(() => {
    for (const t of stopTargets) t.markStopped('deposed');
  });
  process.on('exit', () => {
    for (const t of stopTargets) {
      try {
        t.logLossesAtExit?.();
      } catch (error) {
        console.error('[PremiumManager] Could not log what this stop loses:', error);
      }
    }
  });
}

export function unregisterCacheStop(target: StoppableCache): void {
  stopTargets.delete(target);
  removeHeldSaver(target as HeldSaver);
}

/** Where a subscription's subscription.install.paid line stands (decision 13 of NB10). */
interface InstallLine {
  state: 'buffered' | 'held' | 'queued' | 'landed';
  ticket?: FileTicket | RowTicket;
  /** Taken once, when the line was first built: a payment.webhook op's provider delivers it again after a 503. */
  webhook: boolean;
  line: string;
  entry: AuditEntry;
  providerSubId?: string;
}

interface PendingLine {
  line: string;
  entry: AuditEntry;
  install?: InstallLine;
  ticket?: FileTicket;
}

interface JournalEntry {
  writer: string;
  n: number;
  event: ProviderEvent;
  /** The file that could not be read when the event arrived. */
  file: string;
  ticket?: FileTicket | RowTicket;
  /** Its shared_lines id on a Postgres bot. */
  id?: string;
}

type JournalLine = { writer: string; n: number; event: ProviderEvent; id?: string; node?: string; nodeName?: string };

/** A journal line of the database (decision 40) and whether its writer is live by NB4's test. */
interface SharedJournalLine extends JournalLine {
  id: string;
  live: boolean;
  takeoverSeconds: number | null;
}
type CancelStep = 'done' | 'gone' | 'not saved';
/** An install's outcome (decision 64's in-flight form): its save's op, its save's refusal, or why nothing was installed. */
/** `why` says in words what a skip of the kind, the provider's kinds or the buyer found. */
type InstallOutcome = { op: SaveOp } | { refused: string } | { skipped: string; why?: string };
/** A provider event about a subscription already sold: every type but subscription.created. */
type LifecycleEvent = Exclude<ProviderEvent, { type: 'subscription.created' }>;

/** A change to a migration refused while that migration is being applied. */
export class MigrationBusy extends Error {
  constructor() {
    super('This migration is being applied right now, so nothing was changed. Its outcome shows here when the run ends; reload later to see it.');
  }
}

/** A refusal made before any payment provider call: its answer carries no sentence about a provider call. */
export class BeforeProviderCall extends Error {}

/** The journal's lines in file order; a line that does not parse (cut short or damaged) is returned apart. */
function parseJournal(raw: string): { lines: JournalLine[]; bad: string[] } {
  const lines: JournalLine[] = [];
  const bad: string[] = [];
  for (const text of raw.split('\n')) {
    if (!text.trim()) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      bad.push(text);
      continue;
    }
    if (!parsed || typeof parsed.writer !== 'string' || typeof parsed.n !== 'number' || !parsed.event || typeof parsed.event.type !== 'string') {
      bad.push(text);
      continue;
    }
    lines.push({ writer: parsed.writer, n: parsed.n, event: parsed.event });
  }
  return { lines, bad };
}

/** The provider pause's warning: T23's form when the Dummy provider can't confirm it saved the pause (decision 88). */
function pauseWarning(paused: Subscription, err: any): string {
  return err?.code === 'unconfirmed'
    ? `[PremiumManager] Can't confirm that the Dummy provider saved the pause of subscription ${paused.providerSubId} (${err.reason}); the bot's copy holds it paused in the queue. If the provider's record stays active, the Dummy provider pauses it within about 2 minutes.`
    : `[PremiumManager] provider pauseSubscription failed for '${paused.providerId}': ${err?.message || err}`;
}

/** What adopting an orphan with tier metadata does (NB25 decision 2); `line` is the card's text for it. */
export type AdoptPlan =
  | { kind: 'install'; line: string }
  | { kind: 'refuse'; reason: string; line: string }
  | { kind: 'resume'; days: number | null; from: 'recorded' | 'period'; at?: string; autoRenew: boolean; call: boolean; line: string }
  | { kind: 'queue'; days: number | null; from: 'recorded' | 'period'; at?: string; activeTierId: string; activeTier: string; line: string };

export type PausedDaysLeft = { days: number | null; from: 'recorded'; at: string } | { days: number | null; from: 'period' };

const MAX_RECORDED_DAYS = 36500;

/** NB25 decision 1: the days the bot recorded at its pause, else the whole days to the provider's period end. */
export function pausedDaysLeft(ref: ProviderSubscriptionRef, now: number): PausedDaysLeft {
  const recorded = ref.metadata.pausedDaysLeft;
  if (typeof recorded === 'number' && Number.isInteger(recorded) && recorded >= 0 && recorded <= MAX_RECORDED_DAYS && typeof ref.metadata.pausedAt === 'string') {
    return { days: recorded, from: 'recorded', at: ref.metadata.pausedAt };
  }
  if (ref.state.endDate === null) return { days: null, from: 'period' };
  const end = Date.parse(ref.state.endDate);
  return { days: Number.isFinite(end) ? Math.max(0, Math.ceil((end - now) / DAY_MS)) : 0, from: 'period' };
}

const CANNOT_TAKE_CHANGES = 'premium cannot take changes right now';

/** NB25 decision 2: the plan a page showed against the server's; `line` follows from the compared fields. */
export function samePlan(shown: unknown, plan: AdoptPlan): boolean {
  if (!shown || typeof shown !== 'object' || Array.isArray(shown)) return false;
  const a = shown as Record<string, unknown>;
  const b = plan as unknown as Record<string, unknown>;
  return ['kind', 'days', 'from', 'at', 'autoRenew', 'activeTierId'].every(key => a[key] === b[key]);
}

const dayWords = (days: number): string => `${days} day${days === 1 ? '' : 's'}`;

function utcDate(iso: string): string {
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? at.toISOString().slice(0, 10) : iso;
}

/** NB25 decision 6: the provider whose records follow premium's subscriptions (decision 95's, as intoActiveSlot reads it). */
const followsPremium = (providerId: string): boolean => providerId === 'dummy';

/** "guild <id>" or "user <id>" for an audit line's holder; "guild none" for a line with none. */
function auditWho(entry: AuditEntry): string {
  return entry.holder ? holderWords(entry.holder) : 'guild none';
}

const kindWord = (kind: HolderKind): string => (kind === 'user' ? 'user' : 'server');

/** hasFeature's rule for one gate: the listed features, none when only commands are listed, else every feature. */
function featureIsGated(gate: { gatedFeatures?: unknown; gatedCommands?: unknown }, featureName: string): boolean {
  if (Array.isArray(gate.gatedFeatures)) return gate.gatedFeatures.includes(featureName);
  return !Array.isArray(gate.gatedCommands);
}

/** X2: a tier of one kind asked for a holder of the other. */
function wrongKindText(tier: PremiumTier, holderKind: HolderKind): string {
  return `'${tier.displayName}' is a ${kindWord(tierKind(tier))} tier and cannot be given to a ${kindWord(holderKind)}.`;
}

const PURCHASE_NEEDS_BUYER = 'A paid subscription needs the Discord id of the user who pays; none was given.';
export const BUYER_IS_NOT_THE_USER = "A user's subscription is paid by that user; the buyer given is someone else.";
const NOTICES_ARE_A_SERVERS = "Notices for a user go to that user's direct messages; there is no channel to set.";
const LINK_NEEDS_BUYER = 'A provider account link needs the Discord id of the user who linked it; none was given.';
const NO_PRICE_CHANGE_FOR_USERS = 'Price changes cannot be scheduled for a user tier: a user has no page to accept or decline one until the "My account" page exists.';

type CreatedEvent = Extract<ProviderEvent, { type: 'subscription.created' }>;

/** Whether a provider sells to this kind of holder; a provider that is not registered is taken to sell servers. */
function sellsTo(provider: Pick<PaymentProvider, 'capabilities'> | undefined, kind: HolderKind): boolean {
  return provider ? provider.capabilities.sells.includes(kind) : kind === 'guild';
}

/** A paid sub whose provider keeps billing it while premium queues it, so the provider's end is its end. */
function billedWhileQueued(sub: Subscription): boolean {
  return sub.source === 'paid' && !!sub.providerId && getPaymentRegistry().get(sub.providerId)?.capabilities.billedWhileQueued === true;
}

/** The queue notice's fields for a sub its provider bills while queued: the flag and that provider's sentence. */
function billedQueueNotice(sub: Subscription): Pick<NotificationPayload, 'billedWhileQueued' | 'queuedBilledText'> {
  const text = sub.providerId ? getPaymentRegistry().get(sub.providerId)?.capabilities.queuedBilledText : undefined;
  return { billedWhileQueued: true, ...(text ? { queuedBilledText: text } : {}) };
}

const eventHolder = (event: { holder?: unknown }): HolderKey | null => parseHolder(event.holder)?.key ?? null;

const listedBuyer = (ref: ProviderSubscriptionRef): string | undefined => (isDiscordId(ref.metadata.buyerId) ? ref.metadata.buyerId : undefined);

function eventWords(event: ProviderEvent): string {
  const holder = eventHolder(event);
  return `${event.type} event from ${event.providerId} (subscription ${event.providerSubId}, ${holder ? holderWords(holder) : 'no holder'})`;
}

const sleepOutside = (ms: number): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

/** PL1. */
function recordMissingLine(providerSubId: string, holder: HolderKey): string {
  return `[PremiumManager] The Dummy provider holds no record of subscription ${providerSubId} (${holderWords(holder)}), so nothing was cancelled there; the bot's copy was removed.`;
}

/** A paid subscription whose provider this bot does not register: no call reaches that provider (sheet P4, R2.2). */
function providerGone(sub: Subscription): boolean {
  return !!sub.providerId && !getPaymentRegistry().get(sub.providerId);
}

/** The audit metadata that keeps what an operator needs to end such a subscription at its provider. */
function goneMetadata(sub: Subscription): Record<string, unknown> {
  return { providerNotCalled: true, ...(sub.providerSubId ? { providerSubId: sub.providerSubId } : {}), endDate: sub.endDate };
}

export class PremiumManager {
  private config: PremiumConfig;
  /**
   * Manual-grant ids that have already received the "ending in 24h"
   * heads-up notification, so the ticker doesn't re-DM the same warning
   * every minute. Cleared when the sub is no longer active (expired,
   * revoked, or removed) so a re-grant of the same id (impossible today,
   * but cheap insurance) gets a fresh notification window.
   */
  private endingSoonNotified: Set<string> = new Set();
  /** The cache holds a loaded config; lastRaw is the text it was loaded from or last saved as (undefined: not known). */
  private configLoaded = false;
  private lastRaw: string | null | undefined = undefined;
  /**
   * The sha of the text the cache was built from (decision 13's lastSha). invalidate() keeps it, so a save made from a
   * dropped cache before the next load is built on that version and is refused when the row moved on.
   */
  private cacheSha: string | undefined = undefined;
  private unreadable: { file: string; cause: string } | null = null;
  private loggedUnreadable: string | null = null;
  /** The shas of the stored documents whose left-out entries this process has logged (L1). */
  private loggedLeftOut = new Set<string>();
  private loggedRecheck: string | null = null;
  private lastLoadTry = -Infinity;
  private episodeFile = 'premium-tiers.json';
  private expiryTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  /** Set by the final stop step or a deposition: from then on nothing is written. */
  private stopped: StopKind | null = null;
  private saveHeld = false;
  /** JSON: PL1 lines of removals a held save holds, written once the save of its retry lands. */
  private heldLogs: string[] = [];
  /** invalidate() came while a save was held: the cache is dropped if that save ends without an op. */
  private dropOwed = false;
  private unstorableSave = false;
  /** The ticket of the last premium-tiers.json save this cache handed to the disk. */
  private lastSaveTicket: FileTicket | null = null;
  /** Migrations being applied: changes to them are refused until the run settles. */
  private migrating = new Set<string>();
  private migrationsRunning = false;
  private heldLines: PendingLine[] = [];
  private heldCause: LedgerCause = 'io';
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay = RETRY_FIRST_MS;
  private passing = false;
  /** Provider events kept while the cache could not take them, until a landed save's eventsApplied covers them. */
  private journal: JournalEntry[] = [];
  private replay: 'waiting' | 'running' | null = null;
  private replayLedgers = new WeakSet<WriteLedger>();
  /** Ended replays: whether each raised its marks, and whether it handed an entry kept in memory. */
  private endedReplays = new WeakMap<WriteLedger, { left: boolean; fromMemory: boolean }>();
  private replayBuffer: PendingLine[] = [];
  private replayDropped = false;
  private replayStarted = false;
  private replayHanded = 0;
  /** provider:providerSubId of the adoptions and orphan cancels running in this process. */
  private adopting = new Map<string, 'adoption' | 'cancel'>();
  /** How many adoptions and orphan cancels of each provider:providerSubId have ended in this process. */
  private adoptEnded = new Map<string, number>();
  private raisedMarks: Record<string, number> | null = null;
  /** The first premium-tiers.json ticket issued at or after the replay raised its marks. */
  private marksTicket: FileTicket | RowTicket | null = null;
  private afterDrainLines: PendingLine[] = [];
  private installLines = new Map<string, InstallLine>();
  private installLinesFilled = false;
  private inFlight = new Map<string, { promise: Promise<unknown>; ledger: WriteLedger | undefined }>();
  /** Decision 64: the items of held saves, which the next accepted save of the file takes first (a Postgres bot). */
  private heldCarry: Item[] = [];
  private heldWaits: Array<(outcome: Promise<SaveOutcome>) => void> = [];
  /** Decision 75: the replay's items, which its final save of the marks takes. */
  private replayCarry: Item[] = [];
  private replayWaits: Array<(outcome: Promise<SaveOutcome>) => void> = [];
  private installOfItem = new WeakMap<Item, InstallLine>();
  /** The row op that took each item, for the exit (decision 47). */
  private itemTickets = new WeakMap<Item, RowTicket>();
  /** Decision 40: the journal's lines as the last read of the database gave them. */
  private sharedJournal: SharedJournalLine[] = [];
  /** The ids of the journal lines the last replay handed or found covered, deleted once its marks landed. */
  private replayLineIds: string[] = [];
  private offApplied: (() => void) | null = null;
  /** The cause of the last save refused before an op took it. */
  private lastRefusal: LedgerCause | null = null;
  /** Ops of premium-tiers.json from this process accepted and not settled (decision 96's gate). */
  private openSaves = 0;
  /** NX5 ruling G8-14: every piece of premium's asynchronous work, open until it wrote or gave up. */
  private readonly work = new OpenWork('premium');
  /** Ends the count of the replay's lines while a save of its marks is in flight. */
  private endMarksWork: (() => void) | null = null;

  /** Listener: mirror provider events into the cache. */
  private paidEventHandler = (event: ProviderEvent): void => {
    const inReplay = this.inReplay();
    if (this.stopped && !inReplay) {
      this.refuseEvent(event, this.stopped);
      return;
    }
    this.ensureLoaded();
    if (!inReplay && isBotProcess() && (this.unreadable || this.replay)) {
      this.journalEvent(event);
      return;
    }
    if (!inReplay && !currentLedger() && isBotProcess() && this.sharedBackend()) {
      this.handOutside(event, 1);
      return;
    }
    this.handleEvent(event);
  };

  /**
   * Decision 27's third bullet: an event handed outside every op (a gateway entitlement) whose save is refused
   * 'changed-elsewhere' is handed again in its own console ledger after the stored version is read, at most three hands.
   */
  private handOutside(event: ProviderEvent, hand: number): void {
    this.handOutsideNext(event, hand, this.handleEvent(event));
  }

  private handOutsideNext(event: ProviderEvent, hand: number, made: SaveOp | null | Promise<InstallOutcome>): void {
    void this.work.run(EVENT_WORK, async () => {
      const outcome = made instanceof Promise ? await this.installOutcome(made) : made?.outcome ? await made.outcome : null;
      if (!outcome || typeof outcome !== 'object' || outcome.refused !== 'changed-elsewhere') return;
      if (hand >= 3) {
        console.error(`[PremiumManager] A ${eventWords(event)} could not be applied: premium-tiers.json kept changing on other machines (3 tries); it is lost: ${JSON.stringify(event)}`);
        return;
      }
      await refreshShared([PREMIUM_KEY]);
      await outsideLedgers(() => runSealed('console', null, 'premium', async () => {
        if (this.stopped) {
          this.refuseEvent(event, this.stopped);
          return;
        }
        this.ensureLoaded();
        this.handOutsideNext(event, hand + 1, this.handleEvent(event));
      }));
    }).catch(error => console.error('[PremiumManager] A provider event could not be handed again:', error));
  }

  /** An install's save outcome (64's in-flight form), for the re-hand. */
  private async installOutcome(made: Promise<InstallOutcome>): Promise<SaveOutcome | null> {
    const result = await made;
    if ('refused' in result) return { refused: result.refused };
    if ('op' in result && result.op.outcome) return result.op.outcome;
    return null;
  }

  /** One event: the save it made (null when it saved nothing or was refused), or a created event's install. */
  private handleEvent(event: ProviderEvent): SaveOp | null | Promise<InstallOutcome> {
    const holder = eventHolder(event);
    if (!holder) {
      console.error(`[PremiumManager] A ${event.type} event from ${event.providerId} (subscription ${event.providerSubId}) names no holder; it was not applied: ${JSON.stringify(event)}`);
      return null;
    }
    if (event.type === 'subscription.created') {
      const providerSubId = event.providerSubId;
      const before = this.inFlight.get(providerSubId);
      const created: CreatedEvent = { ...event, holder };
      const promise: Promise<InstallOutcome> = this.work.run(EVENT_WORK, async () => {
        if (before) await before.promise;
        return this.installAsyncSubscription(created);
      }).catch(err => {
        console.error('[PremiumManager] installAsyncSubscription failed:', err);
        return { skipped: err instanceof Error ? err.message : String(err) };
      });
      const tracked = { promise, ledger: currentLedger() };
      this.inFlight.set(providerSubId, tracked);
      void promise.finally(() => {
        if (this.inFlight.get(providerSubId) === tracked) this.inFlight.delete(providerSubId);
      });
      return promise;
    }

    const waited = this.inFlight.get(event.providerSubId);
    if (waited) return this.stateEventAfter(waited.promise, holder, event);
    const made = this.applyLifecycleEvent(holder, event);
    return made === 'unchanged' ? null : made;
  }

  /**
   * Decision 20 of P3: a state event for a subscription whose install (or earlier waiting event) is in flight is
   * applied after it, tracked in `inFlight` under the op's ledger so the op's verdict judges its save. It never
   * rejects: a throw is recorded as a refusal of premium-tiers.json in that ledger and answered `{ refused }`.
   */
  private stateEventAfter(before: Promise<unknown>, holder: HolderKey, event: LifecycleEvent): Promise<InstallOutcome> {
    const providerSubId = event.providerSubId;
    const promise: Promise<InstallOutcome> = this.work.run(EVENT_WORK, async (): Promise<InstallOutcome> => {
      try {
        await before;
        const made = this.applyLifecycleEvent(holder, event);
        if (made === 'unchanged') return { skipped: 'unchanged' };
        return made ? { op: made } : { refused: this.lastRefusal ?? 'io' };
      } catch (error) {
        const cause: LedgerCause = error instanceof DataBackendUnavailableError ? error.causeKey : 'io';
        recordRefusal(cause, PREMIUM_DOC);
        console.error(`[PremiumManager] The ${eventWords(event)} was not applied after the install of its subscription (${error instanceof Error ? error.message : String(error)}): ${JSON.stringify(event)}`);
        return { refused: cause };
      }
    });
    const tracked = { promise, ledger: currentLedger() };
    this.inFlight.set(providerSubId, tracked);
    void promise.finally(() => {
      if (this.inFlight.get(providerSubId) === tracked) this.inFlight.delete(providerSubId);
    });
    return promise;
  }

  /** A state or notice event for a held subscription: the save it made, null when refused, 'unchanged' when none. */
  private applyLifecycleEvent(holder: HolderKey, event: LifecycleEvent): SaveOp | null | 'unchanged' {
    // For lifecycle events on existing subs, find the record (active or paused)
    // by providerSubId and update in place.
    const subs = this.config.subscriptions[holder];
    if (!subs) return 'unchanged';

    const matching = this.findSubscriptionByProviderSubId(subs, event.providerSubId);
    if (!matching) return 'unchanged';
    const { sub } = matching;

    // Renewal failure is a notification-only event - no cache state change.
    // Provider owns the dunning timeline; if it gives up, a separate
    // subscription.expired event fires and triggers the standard expiry path.
    if (event.type === 'subscription.renewal-failed') {
      void this.notify(holder, 'paid.sub.renewal-failed', {
        tierName: this.config.tiers[sub.tierId]?.displayName || sub.tierId,
        providerName: this.providerDisplayName(event.providerId),
        details: event.reason,
      }, { standalone: 'the event changes nothing stored' });
      return 'unchanged';
    }

    // subscription.paused is informational from the provider side: the cache
    // already flipped status to 'paused' when WE moved the sub into the queue.
    // Update resumesAtHint to whatever the provider reported.
    if (event.type === 'subscription.paused') {
      if (event.resumesAt) sub.resumesAtHint = event.resumesAt;
      sub.updatedAt = new Date().toISOString();
      return this.save();
    }

    const carry = newCarry();
    this.applyStateEvent(holder, event, matching, carry);
    return this.save({ carry });
  }

  /**
   * An event that carries the provider's state (decision 110): the state copied, the status mapped, and an expired
   * active sub dropped from the slot with the queue resumed; its items join the carry. No save.
   */
  private applyStateEvent(
    holder: HolderKey,
    event: Extract<ProviderEvent, { state: ProviderSubscriptionState }>,
    matching: { sub: Subscription; location: 'active' | 'paused' },
    carry: Carry,
  ): void {
    const subs = this.config.subscriptions[holder];
    const { sub } = matching;
    this.copyProviderState(holder, sub, event.state);

    if (matching.location === 'paused' && event.state.status === 'expired' && subs) {
      const index = this.findSubscriptionByProviderSubId(subs, event.providerSubId)?.pausedIndex;
      if (index === undefined) return;
      subs.paused.splice(index, 1);
      this.writeAudit({
        timestamp: new Date().toISOString(),
        actor: 'admin',
        action: 'subscription.expire.paid',
        holder,
        subscriptionId: sub.id,
        providerId: event.providerId,
        metadata: { reason: 'ended-while-queued' },
      }, { carry });
      void this.notify(holder, 'paid.sub.expired', {
        tierName: this.config.tiers[sub.tierId]?.displayName || sub.tierId,
        providerName: this.providerDisplayName(event.providerId),
      }, { carry });
      if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];
      return;
    }

    // If the active sub just expired, drop it from the slot and resume queue.
    if (matching.location === 'active' && sub.status === 'expired' && subs) {
      this.writeAudit({
        timestamp: new Date().toISOString(),
        actor: 'admin',
        action: 'subscription.expire.paid',
        holder,
        subscriptionId: sub.id,
        providerId: event.providerId,
      }, { carry });
      void this.notify(holder, 'paid.sub.expired', {
        tierName: this.config.tiers[sub.tierId]?.displayName || sub.tierId,
        providerName: this.providerDisplayName(event.providerId),
      }, { carry });
      delete subs.active;
      this.resumeNext(holder, carry);
    }
  }

  /**
   * Decision 72: a provider's state copied into premium's sub, with the status mapped to premium's three values. A sub
   * in the holder's queue keeps status paused and its held dates, and takes only the state's autoRenew and meta; one
   * whose provider bills it while queued (`billedWhileQueued`) takes the state's endDate as well. A state's startDate
   * of '' (the provider has none) keeps the held one.
   */
  private copyProviderState(holder: HolderKey, sub: Subscription, s: ProviderSubscriptionState): void {
    const subs = this.config.subscriptions[holder];
    if (subs && subs.active?.id !== sub.id && subs.paused.some(p => p.id === sub.id)) {
      if (billedWhileQueued(sub)) sub.endDate = s.endDate;
      sub.autoRenew = s.autoRenew;
      sub.providerMeta = s.meta;
      sub.status = 'paused';
      sub.updatedAt = new Date().toISOString();
      return;
    }
    if (s.startDate !== '') sub.startDate = s.startDate;
    sub.endDate = s.endDate;
    sub.autoRenew = s.autoRenew;
    sub.providerMeta = s.meta;
    sub.updatedAt = new Date().toISOString();
    if (s.status === 'expired') sub.status = 'expired';
    else if (s.status === 'paused') sub.status = 'paused';
    else sub.status = 'active';
  }

  /**
   * Decisions 110 and 113: the Dummy tick's walk events, applied together on the premium sha the tick read, in one
   * save that passes that sha as its base and is never held.
   */
  private walkBatchHandler = (batch: WalkBatch): void => {
    const events = batch.events;
    if (this.stopped) {
      for (const event of events) this.refuseEvent(event, this.stopped);
      return;
    }
    const dropped = (): boolean => {
      if (!this.unreadable && !this.replay) return false;
      for (const event of events) {
        console.warn(this.unreadable
          ? `[PremiumManager] The ${event.type} event for subscription ${event.providerSubId} was not applied: ${this.unreadable.file} cannot be read; the Dummy provider compares the subscription with the bot's copy again at its next checks after it can be read`
          : `[PremiumManager] The ${event.type} event for subscription ${event.providerSubId} was not applied: the bot is still applying the provider events kept in premium-tiers.events.jsonl; the Dummy provider compares the subscription with the bot's copy again at its next checks after that`);
      }
      return true;
    };
    if (dropped()) return;
    this.ensureLoaded();
    if (dropped()) return;
    const found = events.filter(event => {
      const holder = eventHolder(event);
      const subs = holder ? this.config.subscriptions[holder] : undefined;
      return !!subs && !!this.findSubscriptionByProviderSubId(subs, event.providerSubId);
    });
    if (found.length === 0) return;
    const shared = this.sharedBackend();
    if (shared && (this.lastShaOrNull() !== batch.premiumSha || this.saveHeld)) {
      const shaDiffers = this.lastShaOrNull() !== batch.premiumSha;
      for (const event of found) {
        console.warn(shaDiffers
          ? `[PremiumManager] The ${event.type} event for subscription ${event.providerSubId} was not applied: premium-tiers.json changed after the Dummy provider read it; the Dummy provider compares the subscription with the bot's copy again at its next checks`
          : `[PremiumManager] The ${event.type} event for subscription ${event.providerSubId} was not applied: premium-tiers.json holds a change that is not saved yet; the Dummy provider compares the subscription with the bot's copy again at its next checks after that change is saved`);
      }
      return;
    }
    const carry = newCarry();
    let applied = false;
    for (const event of events) {
      const holder = eventHolder(event);
      const subs = holder ? this.config.subscriptions[holder] : undefined;
      const matching = subs ? this.findSubscriptionByProviderSubId(subs, event.providerSubId) : null;
      if (!holder || !matching) continue;
      this.applyStateEvent(holder, event, matching, carry);
      applied = true;
    }
    if (!applied) return;
    if (shared) this.save({ carry, eventBase: batch.premiumSha });
    else this.save({ carry });
  };

  /** The reader's sha (decision 102): premium-tiers.json's sha as the cache holds it; null when it had no row. */
  private lastShaOrNull(): string | null {
    const sha = this.lastSha();
    return sha === undefined || sha === 'absent' ? null : sha;
  }

  /** Premium's answers to the Dummy provider through the registry (decisions 84, 94, 96 and 102). */
  private readonly subscriptionReader = {
    ready: (): boolean => {
      this.ensureLoaded();
      if (this.stopped || this.unreadable || this.replay || !this.configLoaded) return false;
      if (this.saveHeld) return false;
      return !this.premiumOpOpen();
    },
    viewReady: (): boolean => {
      this.ensureLoaded();
      return !this.stopped && !this.unreadable && !this.replay && this.configLoaded;
    },
    read: (providerId: string, holderText: string, providerSubId: string): SubscriptionView | null => {
      this.ensureLoaded();
      const holder = parseHolder(holderText)?.key ?? null;
      const subs = holder ? this.config.subscriptions[holder] : undefined;
      if (!subs) return null;
      const active = subs.active;
      if (active && active.providerId === providerId && active.providerSubId === providerSubId) {
        return { status: 'active', endDate: active.endDate, autoRenew: active.autoRenew, variantId: active.variantId, resumesAt: null, startDate: active.startDate, meta: active.providerMeta };
      }
      const paused = subs.paused.find(p => p.providerId === providerId && p.providerSubId === providerSubId);
      if (!paused) return null;
      return { status: 'paused', endDate: paused.endDate, autoRenew: paused.autoRenew, variantId: paused.variantId, resumesAt: paused.resumesAtHint ?? null, startDate: paused.startDate, meta: paused.providerMeta };
    },
    sha: (): string | null => {
      this.ensureLoaded();
      return this.lastShaOrNull();
    },
  };

  /** An op of premium-tiers.json from this process accepted and not settled (decision 96). */
  private premiumOpOpen(): boolean {
    return this.openSaves > 0;
  }

  /**
   * Resolves once no install started under this ledger is in flight (decision 13 of NB10) and no item made under it is
   * open (NB6 decision 64): its op not settled or its effect still running. In the bot the items part waits at most
   * 8 s from the first call; the web UI waits for them (decision 76).
   */
  async settled(ledger: WriteLedger | undefined): Promise<void> {
    const deadline = isBotProcess() ? Date.now() + CONFIRM_MS : null;
    for (;;) {
      const open = [...this.inFlight.values()].filter(entry => entry.ledger === ledger).map(entry => entry.promise);
      if (open.length > 0) {
        await Promise.all(open);
        continue;
      }
      // Decision 75: the replay's carry is settled by its marks save, after the replay's last wait.
      await itemsSettled(ledger, deadline === null ? null : Math.max(0, deadline - Date.now()), item => this.replayCarry.includes(item));
      if ([...this.inFlight.values()].some(entry => entry.ledger === ledger)) continue;
      return;
    }
  }

  /** Each offering of a tier of the holder's kind whose enabled link for the event's provider sells its variant (sheet P6, 4.2). */
  private offeringsSelling(event: CreatedEvent): Array<{ tierId: string; tier: PremiumTier; offering: TierOffering; link: ProviderLink }> {
    const kind = this.kindOf(event.holder);
    const found: Array<{ tierId: string; tier: PremiumTier; offering: TierOffering; link: ProviderLink }> = [];
    for (const [tierId, tier] of Object.entries(this.config.tiers)) {
      if (tierKind(tier) !== kind) continue;
      for (const offering of tier.offerings ?? []) {
        const link = (offering.providerLinks ?? []).find(l => l.providerId === event.providerId && l.enabled && linkSells(l, event.variantId));
        if (link) found.push({ tierId, tier, offering, link });
      }
    }
    return found;
  }

  /**
   * Async install: webhook-driven providers fire `subscription.created` after
   * a successful checkout. Construct the cache record, snapshot, and route
   * through `installSubscription` so stacking rules apply uniformly.
   */
  private async installAsyncSubscription(
    event: CreatedEvent,
    opts: { carry?: Carry } = {},
  ): Promise<InstallOutcome> {
    const holder = event.holder;
    // Idempotency: webhook deliveries are at-least-once.
    const existing = this.findHeldByProviderSubId(holder, event.providerSubId);
    if (existing) {
      if (isPaymentLedger(currentLedger())) await this.confirmRedelivery(holder, existing);
      return { skipped: 'already' };
    }

    let walkedLink: ProviderLink | undefined;
    if (event.tierFromVariant) {
      const found = this.offeringsSelling(event);
      if (found.length !== 1) {
        const name = this.providerDisplayName(event.providerId);
        const why = found.length === 0
          ? `no ${kindWord(this.kindOf(holder))} tier has an offering that sells '${event.variantId}' through ${name}`
          : `'${event.variantId}' is sold by more than one offering (${found.map(f => `${f.tier.displayName}/${f.offering.label}`).join(', ')})`;
        if (!opts.carry) console.error(`[PremiumManager] subscription.created from ${name} (subscription ${event.providerSubId}, ${holderWords(holder)}) was not installed: ${why}. Wire it to one offering; the bot tries again at its next check.`);
        return { skipped: 'tier', why };
      }
      event = { ...event, tierId: found[0].tierId, offeringId: found[0].offering.id };
      walkedLink = found[0].link;
    }

    const tier = this.config.tiers[event.tierId];
    if (!tier) {
      console.error(`[PremiumManager] subscription.created for unknown tier '${event.tierId}' (provider=${event.providerId}, sub=${event.providerSubId})`);
      return { skipped: 'tier' };
    }
    const offering = tier.offerings.find(o => o.id === event.offeringId);
    if (!offering) {
      console.error(`[PremiumManager] subscription.created for unknown offering '${event.offeringId}' on tier '${event.tierId}'`);
      return { skipped: 'offering' };
    }
    const kind = this.kindOf(holder);
    const seller = getPaymentRegistry().get(event.providerId);
    const buyerId = isDiscordId(event.buyerId) ? event.buyerId : undefined;
    const notInstalled: { skipped: string; why: string } | null = tierKind(tier) !== kind
      ? { skipped: 'kind', why: `'${tier.displayName}' is a ${kindWord(tierKind(tier))} tier` }
      : !sellsTo(seller, kind)
        ? { skipped: 'provider-kind', why: `${this.providerDisplayName(event.providerId)} does not sell ${kindWord(kind)} subscriptions` }
        : buyerId === undefined
          ? { skipped: 'buyer', why: 'it names no buyer' }
          : kind === 'user' && buyerId !== parseHolder(holder)?.id
            ? { skipped: 'buyer', why: 'its buyer is not the user it is for' }
            : null;
    const endedByProvider = seller?.capabilities.endedByProviderOnly === true;
    const sellingLink = walkedLink ?? offering.providerLinks.find(l => l.providerId === event.providerId);
    if (!notInstalled && event.soldVariantOnly && !linkSells(sellingLink, event.variantId)) {
      const name = this.providerDisplayName(event.providerId);
      const own = seller?.capabilities.variantNotSoldText;
      const next = endedByProvider
        ? own ? `${own} The bot tries again at its next check.` : `The member cancels it in ${name}; the bot tries again at its next check.`
        : `If ${name} keeps billing it, cancel it there; refund it at ${name} if it was paid.`;
      if (!opts.carry) console.error(`[PremiumManager] subscription.created from ${name} (subscription ${event.providerSubId}, ${holderWords(holder)}) was not installed: offering '${offering.label}' does not sell variant '${event.variantId}' through ${name}. ${next}`);
      return { skipped: 'variant', why: `offering '${offering.label}' does not sell variant '${event.variantId}'` };
    }
    if (notInstalled) {
      // An adoption (it brings its carry) answers with these words itself; no created event came from the provider.
      if (!opts.carry) console.error(`[PremiumManager] subscription.created from ${event.providerId} (subscription ${event.providerSubId}, ${holderWords(holder)}) was not installed: ${notInstalled.why}`);
      return notInstalled;
    }
    if (event.soldVariantOnly) {
      const samePriority = (s: Subscription | undefined, status: 'active' | 'paused'): boolean => !!s && s.status === status
        && (s.endDate === null || Date.parse(s.endDate) > Date.now())
        && (this.config.tiers[s.tierId]?.priority ?? 0) === (tier.priority ?? 0);
      const record = this.config.subscriptions[holder];
      // In the queue too only for a provider that offers a refused purchase again at its next check (sheet P6, claim 11).
      const held = samePriority(record?.active, 'active') ? record!.active
        : endedByProvider ? record?.paused.find(p => samePriority(p, 'paused')) : undefined;
      if (held) {
        const name = this.providerDisplayName(event.providerId);
        const heldName = this.config.tiers[held.tierId]?.displayName || held.tierId;
        const own = seller?.capabilities.variantNotSoldText;
        const lead = held.source === 'paid' && held.providerId === event.providerId
          ? `If it replaces that subscription, it is installed once ${name} ends the old one`
          : `The bot tries again at each check, so it is installed once '${heldName}' ends`;
        const next = !endedByProvider
          ? `If ${name} keeps billing it, cancel it there; refund it at ${name} if it was paid.`
          : own ? `${lead}. ${own}` : `${lead}; otherwise the member cancels it in ${name}.`;
        if (!opts.carry) console.error(`[PremiumManager] subscription.created from ${name} (subscription ${event.providerSubId}, ${holderWords(holder)}) was not installed: ${holderWords(holder)} already holds '${heldName}' at that priority. ${next}`);
        return { skipped: 'priority', why: `${holderWords(holder)} already holds '${heldName}' at that priority` };
      }
    }

    const variant = event.variantSnapshot
      ?? this.findCachedVariant(offering, event.providerId, event.variantId);

    const purchasedSnapshot = this.buildPurchasedSnapshot(
      tier,
      offering,
      variant,
      event.providerId,
    );

    const nowIso = new Date().toISOString();
    const sub: Subscription = {
      id: newSubscriptionId(),
      tierId: event.tierId,
      source: 'paid',
      offeringId: event.offeringId,
      variantId: event.variantId,
      providerId: event.providerId,
      providerSubId: event.providerSubId,
      providerMeta: event.state.meta,
      purchasedSnapshot,
      buyerId,
      startDate: event.state.startDate === '' ? nowIso : event.state.startDate,
      endDate: event.state.endDate,
      autoRenew: event.state.autoRenew,
      status: event.state.status === 'expired' ? 'expired'
        : event.state.status === 'paused' ? 'paused'
        : 'active',
      couponCode: event.couponCode,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const carry = opts.carry ?? newCarry();
    this.writeAudit({
      timestamp: nowIso,
      actor: 'admin',
      action: 'subscription.install.paid',
      holder,
      tierId: event.tierId,
      offeringId: event.offeringId,
      providerId: event.providerId,
      subscriptionId: sub.id,
      metadata: { variantId: event.variantId, buyerId },
    }, { carry }, event.providerSubId);
    const started: NotificationPayload = {
      tierName: tier.displayName,
      providerName: this.providerDisplayName(event.providerId),
      endDate: sub.endDate,
    };
    const choosesNotice = billedWhileQueued(sub);
    if (!choosesNotice) void this.notify(holder, 'paid.sub.started', started, { carry });
    let op: SaveOp | null;
    try {
      op = await this.installSubscription(holder, sub, carry, choosesNotice ? { started } : {});
    } catch (error) {
      forgetItems(carry.items.splice(0));
      throw error;
    }
    return op ? { op } : { refused: this.lastRefusal ?? 'io' };
  }

  /**
   * A delivery of a subscription already in the cache, in a payment op: its ledger judges a save of the file that holds
   * the subscription and the subscription's install line, which it writes when the audit file has none.
   */
  private async confirmRedelivery(holder: HolderKey, sub: Subscription): Promise<void> {
    let line = this.installLines.get(sub.id);
    if (!line && !this.installLinesFilled) {
      if (!(await this.fillInstallLines())) {
        this.save();
        recordRefusal('io', AUDIT_DOC);
        return;
      }
      line = this.installLines.get(sub.id);
    }
    if (!line) {
      const carry = newCarry();
      this.writeAudit({
        timestamp: new Date().toISOString(),
        actor: 'admin',
        action: 'subscription.install.paid',
        holder,
        tierId: sub.tierId,
        offeringId: sub.offeringId,
        providerId: sub.providerId,
        subscriptionId: sub.id,
        metadata: { variantId: sub.variantId, redelivered: true, buyerId: sub.buyerId },
      }, { carry }, sub.providerSubId);
      this.save({ carry });
      return;
    }
    this.save();
    if (line.state === 'buffered' || line.state === 'held') {
      recordRefusal(line.state === 'held' ? this.heldCause : 'io', AUDIT_DOC);
      markRetried(AUDIT_DOC);
      return;
    }
    if (line.state === 'queued' && line.ticket && !landed(line.ticket)) recordTicket(line.ticket);
  }

  /**
   * Fills installLines from the whole audit log, once per hold of the lock; false when it cannot be read. On a Postgres
   * bot the log is the audit key's lines (NB6 decision 41); a line marked notSaved records a change that was not saved.
   */
  private async fillInstallLines(): Promise<boolean> {
    let raw: string | null;
    if (this.sharedBackend()) {
      const read = await readLines(AUDIT_KEY);
      if (!read.ok) {
        console.error(`[PremiumManager] Cannot read premium-tiers.audit.jsonl (${read.cause}); the delivery is answered 503 and the next one reads it again`);
        return false;
      }
      raw = read.lines.map(l => l.line).join('\n');
    } else {
      try {
        raw = readRawStrict(AUDIT_PATH);
      } catch (error) {
        console.error(`[PremiumManager] Cannot read premium-tiers.audit.jsonl (${errnoOf(error)}); the delivery is answered 503 and the next one reads it again`);
        return false;
      }
    }
    for (const text of (raw ?? '').split('\n')) {
      const trimmed = text.trim();
      if (!trimmed) continue;
      let entry: AuditEntry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (entry?.action !== 'subscription.install.paid' || typeof entry.subscriptionId !== 'string') continue;
      if (entry.metadata && typeof entry.metadata === 'object' && 'notSaved' in entry.metadata) continue;
      if (!this.installLines.has(entry.subscriptionId)) {
        this.installLines.set(entry.subscriptionId, { state: 'landed', webhook: false, line: `${trimmed}\n`, entry });
      }
    }
    this.installLinesFilled = true;
    return true;
  }

  constructor() {
    this.config = defaultConfig();
    const registry = getPaymentRegistry();
    registry.on('provider.event', this.paidEventHandler);
    registry.on('provider.walk-batch', this.walkBatchHandler);
    registry.setSubscriptionReader?.(this.subscriptionReader);
    // Decision 13: another machine's change applied to the mirror drops the cache; the next use loads it.
    this.offApplied = onSharedApplied(PREMIUM_KEY, () => this.invalidate());
    if (isBotProcess()) {
      registerCacheStop(this);
      addAfterDrainStep(() => this.afterDrain());
      setSharedLinesPassStep(() => this.readSharedJournal(true));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopExpiryChecker();
    this.clearRetry();
    unregisterCacheStop(this);
    const registry = getPaymentRegistry();
    registry.off('provider.event', this.paidEventHandler);
    registry.off('provider.walk-batch', this.walkBatchHandler);
    registry.setSubscriptionReader?.(null);
    this.offApplied?.();
    this.offApplied = null;
    if (isBotProcess()) setSharedLinesPassStep(null);
  }

  // ============================================================================
  // CONFIG I/O
  // ============================================================================

  /**
   * Reads premium-tiers.json (and, in the bot, its event journal) and records nothing in the caller's ledger. An
   * absent file gives the defaults in memory; a file that cannot be read or parsed leaves the cache unreadable.
   */
  load(): void {
    this.lastLoadTry = Date.now();
    let raw: string | null;
    try {
      raw = readRawStrict(CONFIG_PATH);
    } catch (error) {
      this.becomeUnreadable('premium-tiers.json', errnoOf(error));
      return;
    }
    let loaded: Partial<PremiumConfig> | null = null;
    if (raw !== null) {
      try {
        loaded = JSON.parse(raw) as Partial<PremiumConfig>;
        if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) throw new Error('not a JSON object');
      } catch (error) {
        this.becomeUnreadable('premium-tiers.json', `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    let journalRaw: string | null = null;
    if (isBotProcess() && !this.sharedBackend()) {
      try {
        journalRaw = readRawStrict(JOURNAL_PATH);
      } catch (error) {
        this.becomeUnreadable(JOURNAL_FILE, errnoOf(error));
        return;
      }
    }
    const leftOut: LeftOut = { records: 0, noBuyer: 0, links: 0, decisions: 0 };
    this.config = loaded ? normalizeConfig(loaded, leftOut) : defaultConfig();
    this.lastRaw = raw;
    this.cacheSha = raw === null ? 'absent' : shaOf(Buffer.from(raw, 'utf8'));
    if (leftOutTotal(leftOut) > 0 && !this.loggedLeftOut.has(this.cacheSha)) {
      this.loggedLeftOut.add(this.cacheSha);
      console.error(`[PremiumManager] premium-tiers.json holds entries this version does not read: ${leftOutCounts(leftOut)}. They are not loaded, and the next premium save writes the file without them.`);
    }
    this.configLoaded = true;
    if (this.unreadable) console.log(`[PremiumManager] ${this.unreadable.file} can be read again`);
    this.unreadable = null;
    this.loggedUnreadable = null;
    if (!isBotProcess()) return;
    const marks = this.config.eventsApplied ?? {};
    const above = (writer: string, n: number) => n > (marks[writer] ?? 0);
    const stored = this.sharedBackend() ? this.replayableLines() : journalRaw !== null ? parseJournal(journalRaw).lines : [];
    const pending = stored.some(l => above(l.writer, l.n)) || this.journal.some(e => above(e.writer, e.n));
    if (pending) {
      this.replay = 'waiting';
      this.startReplayIfReady();
      return;
    }
    if (this.sharedBackend()) this.deleteJournalLines(stored.map(l => l.id!).filter(Boolean));
    else if (journalRaw !== null) this.queueJournalDelete();
  }

  private becomeUnreadable(file: string, cause: string): void {
    this.unreadable = { file, cause };
    this.episodeFile = file;
    this.configLoaded = false;
    this.lastRaw = undefined;
    this.config = defaultConfig();
    const key = `${file}|${cause}`;
    if (this.loggedUnreadable === key) return;
    this.loggedUnreadable = key;
    console.error(`[PremiumManager] ${file} cannot be read (${cause}); premium answers Free and premium changes are refused until it can be read`);
  }

  /**
   * The bot holds the lock, so its cache is current once loaded (a failed load is tried again at most every 5 s). So
   * does the web UI while it holds the lock. Otherwise it reloads when the file, read through the queue, differs from
   * the text it last loaded or saved; a failed read keeps the cache.
   */
  private ensureLoaded(): void {
    if (this.configLoaded) {
      if (isBotProcess() || this.lastRaw === undefined || writerLockDepth() > 0) return;
      let raw: string | null;
      try {
        raw = readRawStrict(CONFIG_PATH);
      } catch (error) {
        const cause = errnoOf(error);
        if (this.loggedRecheck !== cause) {
          this.loggedRecheck = cause;
          console.error(`[PremiumManager] premium-tiers.json could not be read to check for changes (${cause}); kept the loaded copy`);
        }
        return;
      }
      this.loggedRecheck = null;
      if (raw === this.lastRaw) return;
    } else if (this.unreadable && Date.now() - this.lastLoadTry < LOAD_RETRY_MS) {
      return;
    }
    this.load();
  }

  /**
   * Drops the cache (the web UI, at each take of the writer lock and after a local op that was not ok). A held save
   * keeps the cache it was made from until its retry is sent, so a change applied meanwhile refuses that retry.
   */
  invalidate(): void {
    if (this.saveHeld) {
      this.dropOwed = true;
      return;
    }
    this.dropOwed = false;
    this.configLoaded = false;
    this.lastRaw = undefined;
    this.lastLoadTry = -Infinity;
    // In the bot a line it wrote that has not landed is still on its way: it stays, so the exit log can report it. The
    // web UI's local chain has landed or cancelled each of its writes before the cache is dropped.
    for (const [id, line] of this.installLines) {
      if (!isBotProcess() || line.state === 'landed' || (line.ticket && landed(line.ticket))) this.installLines.delete(id);
    }
    this.installLinesFilled = false;
  }

  /** The refusal text of an op while premium-tiers.json or its journal cannot be read; null when both can. */
  unreadableText(): string | null {
    this.ensureLoaded();
    if (!this.unreadable) return null;
    return this.unreadable.file === JOURNAL_FILE
      ? `premium-tiers.events.jsonl cannot be read (${this.unreadable.cause}); nothing was saved. Make that file readable (premium-tiers.json itself is fine), then try again.`
      : `premium-tiers.json cannot be read (${this.unreadable.cause}); nothing was saved. Fix or restore the file, then try again.`;
  }

  /** The refusal text while kept provider events wait to be applied; null when none wait. */
  heldEventsText(): string | null {
    this.ensureLoaded();
    if (this.replay === 'waiting') {
      return `Premium holds provider events received while ${this.episodeFile} could not be read; the bot applies them once it runs normally and is connected to Discord. Nothing was saved. Try again then.`;
    }
    if (this.replay === 'running') {
      return `Premium is applying provider events received while ${this.episodeFile} could not be read; nothing was saved. Try again in a moment.`;
    }
    if (this.sharedBackend()) return this.foreignJournalText();
    if (isBotProcess()) return null;
    let raw: string | null;
    try {
      raw = readRawStrict(JOURNAL_PATH);
    } catch (error) {
      return `premium-tiers.events.jsonl cannot be read (${errnoOf(error)}); nothing was saved. Make that file readable (premium-tiers.json itself is fine), then try again.`;
    }
    if (raw === null) return null;
    const marks = this.config.eventsApplied ?? {};
    return parseJournal(raw).lines.some(l => l.n > (marks[l.writer] ?? 0))
      ? 'Premium holds provider events the bot has not applied yet (premium-tiers.events.jsonl); nothing was saved. Start the bot to apply them, then try again.'
      : null;
  }

  private refusalText(): string {
    if (this.stopped) return `Nothing was saved: ${stopWords(this.stopped)}.`;
    const text = this.unreadableText() ?? this.heldEventsText();
    if (text) return text;
    return orderRefusesGlobalWrite()
      ? 'Nothing was saved: the bot is in maintenance.'
      : 'Premium cannot take changes right now; nothing was saved.';
  }

  /** A mutating method's entry check: true when it must refuse, recorded in the current ledger, before it changes the cache. */
  private refusedAtEntry(): boolean {
    this.ensureLoaded();
    const cause: LedgerCause | null = this.stopped ? stopCause(this.stopped) : this.unreadable ? 'io' : this.replay ? 'not-ready'
      : orderRefusesGlobalWrite() ? 'maintenance' : null;
    if (!cause) return false;
    recordRefusal(cause, PREMIUM_DOC);
    return true;
  }

  /** A tick (expiry, due migrations, a migration notice's stamp) does nothing while the cache cannot be written. */
  private cannotWrite(): boolean {
    return !!this.stopped || !!this.unreadable || !!this.replay;
  }

  private inReplay(): boolean {
    const ledger = currentLedger();
    return !!ledger && !!this.replayLedgers && this.replayLedgers.has(ledger);
  }

  /**
   * Saves the whole cache (NB6 decision 63): the save takes the carry's items into its op. In the bot a save the disk
   * refuses stays in the cache and is retried (it answers held, and its items join the held carry); a refusal of the
   * stop or a deposition, and every save while the cache is unreadable or replaying, is not. null: refused.
   */
  private save(opts: { carry?: Carry; eventBase?: string | null } = {}): SaveOp | null {
    const items = opts.carry ? opts.carry.items.splice(0) : [];
    if (this.inReplay()) {
      if (!this.sharedBackend()) {
        runItems(items);
        return { key: PREMIUM_KEY, outcome: null };
      }
      // Decision 75: the replay's final save of the marks takes its carry.
      this.replayCarry.push(...items);
      return { key: PREMIUM_KEY, outcome: new Promise(resolve => this.replayWaits.push(resolve)) };
    }
    const cause: LedgerCause | null = this.stopped ? stopCause(this.stopped) : this.unreadable ? 'io' : this.replay ? 'not-ready' : null;
    if (cause) {
      recordRefusal(cause, PREMIUM_DOC);
      this.refuseItems(items, cause);
      return null;
    }
    return this.writeCache(items, opts.eventBase);
  }

  /** On a Postgres bot premium's files are shared keys: rows of the main database, its items ride their ops. */
  private sharedBackend(): boolean {
    return resolveDataBackend() === 'postgres';
  }

  /** Decision 13: the sha of the bytes the cache was loaded from or last saved; 'absent' for defaults with no file. */
  private lastSha(): string | undefined {
    return this.cacheSha;
  }

  private writeCache(items: Item[] = [], eventBase?: string | null): SaveOp | null {
    const shared = this.sharedBackend();
    const taken = shared ? [...this.heldCarry.splice(0), ...items] : items;
    const content = JSON.stringify(this.config, null, 2);
    const base = eventBase !== undefined ? eventBase ?? 'absent' : this.lastSha();
    const lines = taken.filter(i => i.kind === 'audit').map(i => ({ id: i.id, line: Buffer.from(i.line!, 'utf8') }));
    const options = shared
      ? { scope: 'global' as const, ...(base !== undefined ? { baseSha: base } : {}), ...(lines.length > 0 ? { lines: { key: AUDIT_KEY, lines } } : {}) }
      : { scope: 'global' as const };
    let cause: LedgerCause;
    try {
      const tracked = saveDataTracked('premium-tiers.json', options, this.config);
      if (tracked.outcome === 'saved') {
        this.lastRaw = content;
        this.cacheSha = shaOf(Buffer.from(content, 'utf8'));
        this.saveHeld = false;
        this.dropOwed = false;
        this.unstorableSave = false;
        if (tracked.ticket.kind === 'file') this.lastSaveTicket = tracked.ticket;
        if (this.raisedMarks && !this.marksTicket && (tracked.ticket.kind === 'file' || tracked.ticket.kind === 'row')) this.setMarksTicket(tracked.ticket);
        if (tracked.ticket.kind === 'row') {
          const outcome = this.watchOp(tracked.ticket, taken);
          this.answerWaits(outcome);
          return { key: PREMIUM_KEY, outcome, ticket: tracked.ticket };
        }
        this.answerWaits(null);
        runItems(taken);
        if (tracked.ticket.kind === 'file') this.logWhenLanded(tracked.ticket, this.heldLogs.splice(0));
        return { key: PREMIUM_KEY, outcome: null, ticket: tracked.ticket };
      }
      cause = tracked.outcome === 'frozen' ? 'frozen' : tracked.cause;
    } catch (error) {
      if (error instanceof DataBackendUnavailableError) {
        cause = error.causeKey;
      } else {
        console.error('[PremiumManager] Failed to save config:', error);
        recordRefusal('io', PREMIUM_DOC);
        cause = 'io';
      }
    }
    if (cause === 'unstorable' && eventBase === undefined) {
      this.saveHeld = false;
      this.heldLogs.length = 0;
      if (this.dropOwed) this.invalidate();
      this.unstorableSave = true;
      this.refuseItems(taken, cause);
      return null;
    }
    if (eventBase !== undefined) {
      // Decision 108: a walk batch's save is never held; it does what a refusal at the flush does.
      this.invalidate();
      this.refuseItems(taken, cause);
      return null;
    }
    if (cause === 'node-stopping' || cause === 'writer-lost' || !isBotProcess()) {
      this.refuseItems(taken, cause);
      return null;
    }
    this.saveHeld = true;
    markRetried(PREMIUM_DOC);
    this.armRetry();
    if (shared) {
      // Decision 64: a held save's list waits for the next accepted save of the file, which takes it first.
      this.heldCarry.push(...taken);
      return { key: PREMIUM_KEY, outcome: new Promise(resolve => this.heldWaits.push(resolve)) };
    }
    runItems(taken);
    return { key: PREMIUM_KEY, outcome: null };
  }

  /** The held saves' handles answer with the op of the save that took their lists. */
  private answerWaits(outcome: Promise<SaveOutcome> | null): void {
    const waits = this.heldWaits.splice(0);
    for (const resolve of waits) resolve(outcome ?? Promise.resolve<SaveOutcome>('landed'));
  }

  /** Settles a save's items with its op (decision 64), and drops the cache when another machine's change refused it. */
  private watchOp(ticket: RowTicket, items: Item[]): Promise<SaveOutcome> {
    for (const item of items) {
      this.itemTickets.set(item, ticket);
      const install = this.installOfItem.get(item);
      if (install) install.ticket = ticket;
    }
    this.openSaves += 1;
    return this.work.track(SAVE_WORK, rowOutcome(ticket).then((outcome): SaveOutcome => {
      this.openSaves -= 1;
      if (outcome === 'landed') {
        landItems(items, ticket);
        return 'landed';
      }
      if (outcome === 'unconfirmed') {
        failItems(items, 'unconfirmed', this.itemSink);
        return 'unconfirmed';
      }
      const cause = outcome.refused.cause;
      if (cause === 'changed-elsewhere') {
        if (this.saveHeld) this.refuseHeldSave(cause);
        this.invalidate();
      }
      failItems(items, { refused: cause, words: causeWords(cause) }, this.itemSink);
      return { refused: cause };
    }));
  }

  /** A held save made on a cache another machine's change refused: its retry would be refused too, so it is now. */
  private refuseHeldSave(cause: LedgerCause): void {
    const carried = this.heldCarry.splice(0);
    if (carried.length > 0) failItems(carried, { refused: cause, words: causeWords(cause) }, this.itemSink);
    for (const resolve of this.heldWaits.splice(0)) resolve(Promise.resolve<SaveOutcome>({ refused: cause }));
    this.saveHeld = false;
    this.dropOwed = false;
  }

  /** A save refused before any op took its items: on Postgres as an op refused (marked lines), on JSON each dropped. */
  private refuseItems(items: Item[], cause: LedgerCause): void {
    this.lastRefusal = cause;
    if (items.length === 0) return;
    if (this.stopped) {
      failItems(items, { refused: cause, words: causeWords(cause) }, this.itemSink);
      return;
    }
    if (this.sharedBackend()) failItems(items, { refused: cause, words: causeWords(cause) }, this.itemSink);
    else dropItems(items, { kind: 'refused', words: causeWords(cause) });
  }

  private readonly itemSink: ItemSink = {
    stopWords: () => (this.stopped ? stopWords(this.stopped) : null),
    writeMarked: lines => {
      outsideLedgers(() => carryLines(AUDIT_KEY, lines, { lockKey: PREMIUM_KEY }));
    },
  };

  // ============================================================================
  // AUDIT LOG
  // ============================================================================

  /**
   * An audit line (decision 63): with `{ carry }` it is stored by the op of the save that takes the carry; standalone it
   * is written at once. After the stop nothing is made and the line is logged as lost. providerSubId names an install
   * line's subscription.
   */
  private writeAudit(entry: AuditEntry, link: Link, providerSubId?: string): void {
    const line = JSON.stringify(entry);
    if (this.stopped) {
      // Decision 75: a replay the stop ends drops its lines with no log; the journal keeps the events.
      if (this.inReplay()) return;
      recordRefusal(stopCause(this.stopped), AUDIT_DOC);
      console.error(entry.action === 'subscription.install.paid' && typeof entry.subscriptionId === 'string'
        ? this.installLineLost({ state: 'queued', webhook: paymentOpOf(currentLedger()) === 'payment.webhook', line: `${line}\n`, entry, providerSubId }, 'was not written', this.stopped)
        : `[PremiumManager] The audit line ${entry.action} (${auditWho(entry)}, ${entry.timestamp}) was not written: ${stopWords(this.stopped)}; it is lost`);
      return;
    }
    let install: InstallLine | undefined;
    if (entry.action === 'subscription.install.paid' && typeof entry.subscriptionId === 'string') {
      install = { state: 'queued', webhook: paymentOpOf(currentLedger()) === 'payment.webhook', line: `${line}\n`, entry, providerSubId };
      this.installLines.set(entry.subscriptionId, install);
    }
    if ('standalone' in link) {
      if (!this.sharedBackend()) {
        this.writeAuditLine(entry, install);
        return;
      }
      const ticket = carryLines(AUDIT_KEY, [{ id: crypto.randomUUID(), line }]);
      recordTicket(ticket);
      if (install) install.ticket = ticket;
      return;
    }
    const item = makeItem({
      kind: 'audit',
      id: crypto.randomUUID(),
      owner: this,
      line,
      marked: (cause, at) => JSON.stringify({ ...entry, metadata: { ...(entry.metadata ?? {}), notSaved: { cause, at } } }),
      run: () => this.writeAuditLine(entry, install),
      drop: how => {
        if (how.kind === 'stopped') {
          console.error(`[PremiumManager] The audit line ${entry.action} (${auditWho(entry)}, ${entry.timestamp}) was not written: ${how.words}; it is lost`);
        } else if (how.kind === 'unsure') {
          console.error(`[PremiumManager] The audit line ${entry.action} (${auditWho(entry)}, ${entry.timestamp}) was being written ${how.words}; can't confirm whether it is stored: ${line}`);
        } else if (how.kind === 'refused') {
          console.error(`[PremiumManager] The audit line ${entry.action} (${auditWho(entry)}, ${entry.timestamp}) was not written: the change it records was not saved (${how.words})`);
        }
      },
      settledLine: state => {
        if (!install || !entry.subscriptionId) return;
        if (state === 'landed') install.state = 'landed';
        else if (this.installLines.get(entry.subscriptionId) === install) this.installLines.delete(entry.subscriptionId);
      },
    });
    if (install) this.installOfItem.set(item, install);
    link.carry.items.push(item);
  }

  /** NB10's path for one line (a JSON bot): the replay's buffer, else append, or hold it behind the lines held before it. */
  private writeAuditLine(entry: AuditEntry, install: InstallLine | undefined): void {
    const line = JSON.stringify(entry) + '\n';
    if (this.inReplay()) {
      if (this.replayDropped) {
        if (install) this.installLines.delete(entry.subscriptionId!);
        return;
      }
      if (install) install.state = 'buffered';
      this.replayBuffer.push({ line, entry, install });
      return;
    }
    this.placeLine({ line, entry, install });
  }

  /** The audit bullet's rules for one line outside the replay: append, or hold it behind the lines held before it. */
  private placeLine(pending: PendingLine): void {
    const { entry, install } = pending;
    if (this.stopped) {
      recordRefusal(stopCause(this.stopped), AUDIT_DOC);
      if (install) {
        this.installLines.delete(entry.subscriptionId!);
        console.error(this.installLineLost(install, 'was not written', this.stopped));
      } else {
        console.error(`[PremiumManager] The audit line ${entry.action} (${auditWho(entry)}, ${entry.timestamp}) was not written: ${stopWords(this.stopped)}; it is lost`);
      }
      return;
    }
    if (isBotProcess() && this.heldLines.length > 0) {
      recordRefusal(this.heldCause, AUDIT_DOC);
      markRetried(AUDIT_DOC);
      if (install) install.state = 'held';
      this.heldLines.push(pending);
      return;
    }
    const result = this.appendLine(pending.line);
    if (result.kind === 'appended') {
      if (install) {
        install.state = 'queued';
        install.ticket = result.ticket;
      }
      return;
    }
    if (!isBotProcess()) {
      if (install) this.installLines.delete(entry.subscriptionId!);
      return;
    }
    if (result.cause === 'node-stopping' || result.cause === 'writer-lost') {
      if (install) this.installLines.delete(entry.subscriptionId!);
      const kind: StopKind = result.cause === 'writer-lost' ? 'deposed' : 'stopping';
      console.error(`[PremiumManager] The audit line ${entry.action} (${auditWho(entry)}, ${entry.timestamp}) was not written: ${stopWords(kind)}; it is lost`);
      return;
    }
    markRetried(AUDIT_DOC);
    this.heldCause = result.cause;
    if (install) install.state = 'held';
    this.heldLines.push(pending);
    this.armRetry();
  }

  private appendLine(line: string): { kind: 'appended'; ticket: FileTicket } | { kind: 'refused'; cause: LedgerCause } {
    try {
      const result = appendDataTracked('premium-tiers.audit.jsonl', { scope: 'global' }, line);
      if (result.outcome === 'appended' && result.ticket.kind === 'file') return { kind: 'appended', ticket: result.ticket };
      return { kind: 'refused', cause: result.outcome === 'refused' ? result.cause : 'frozen' };
    } catch (error) {
      if (error instanceof DataBackendUnavailableError) return { kind: 'refused', cause: error.causeKey };
      console.error('[PremiumManager] writeAudit failed:', error);
      return { kind: 'refused', cause: 'io' };
    }
  }

  // ============================================================================
  // SAVE RETRY AND STOP (bot process)
  // ============================================================================

  private armRetry(): void {
    if (this.retryTimer || this.stopped || this.passing || this.disposed) return;
    this.retryTimer = outsideLedgers(() => setTimeout(() => {
      this.retryTimer = null;
      this.retryPass();
    }, this.retryDelay));
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private retryPass(): void {
    if (this.stopped || this.disposed) return;
    this.runPass();
    if (this.saveHeld || this.heldLines.length > 0) {
      this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
      this.armRetry();
    } else {
      this.retryDelay = RETRY_FIRST_MS;
    }
  }

  /**
   * One pass outside any ledger: the held save, then the held audit lines in order until one is refused. They are
   * changes premium accepted, so a save order's refusal does not refuse them (NX5 ruling G8-9).
   */
  private runPass(): void {
    this.passing = true;
    try {
      outsideLedgers(() => runHeldResave(() => {
        if (this.saveHeld) {
          this.writeCache();
          if (this.saveHeld) return;
        }
        while (this.heldLines.length > 0) {
          const held = this.heldLines[0];
          const result = this.appendLine(held.line);
          if (result.kind !== 'appended') {
            if (result.cause !== 'node-stopping' && result.cause !== 'writer-lost') this.heldCause = result.cause;
            return;
          }
          this.heldLines.shift();
          if (held.install) {
            held.install.state = 'queued';
            held.install.ticket = result.ticket;
          }
        }
      }));
    } finally {
      this.passing = false;
    }
  }

  /** The save run behind a maintenance answer: one pass now; the retry timer keeps its turn for what stays held. */
  resaveHeld(): void {
    if (this.stopped || this.disposed || (!this.saveHeld && this.heldLines.length === 0)) return;
    this.runPass();
  }

  /** The files whose accepted change premium holds unsaved: the held save, and the audit file behind held lines. */
  heldFiles(): string[] {
    if (this.disposed) return [];
    return [...(this.saveHeld ? [CONFIG_PATH] : []), ...(this.heldLines.length > 0 ? [AUDIT_PATH] : [])];
  }

  /** NX5 ruling G8-14: premium's open asynchronous work in words; null when none is open. */
  openWork(): string | null {
    return this.disposed ? null : this.work.words();
  }

  /** A deposition: nothing more is written, and every later save, line, event and notice is refused or logged. */
  markStopped(kind: StopKind): void {
    if (this.stopped) return;
    this.stopped = kind;
    this.clearRetry();
  }

  /** The final stop step: stops the timers, runs one last pass, sets stopped and logs what is still held. */
  finalStop(): void {
    if (this.disposed) return;
    this.clearRetry();
    this.stopExpiryChecker();
    if (!this.stopped) {
      this.runPass();
      this.stopped = 'stopping';
    }
    const kind = this.stopped;
    if (this.saveHeld) {
      console.error(this.raisedMarks && !this.marksLanded()
        ? `[PremiumManager] premium-tiers.json holds changes the disk refused. The kept provider events stay in premium-tiers.events.jsonl, and the next normal start of the bot applies them again; any change made after them is ${lostWords(kind)}`
        : `[PremiumManager] premium-tiers.json holds changes the disk refused; they are ${lostWords(kind)}`);
    } else if (this.unstorableSave) {
      console.error(this.raisedMarks && !this.marksLanded()
        ? `[PremiumManager] premium-tiers.json holds changes too large to store (one write holds at most 4 MiB). The kept provider events stay in premium-tiers.events.jsonl, and the next normal start of the bot applies them again; any change made after them is ${lostWords(kind)}`
        : `[PremiumManager] premium-tiers.json holds changes too large to store (one write holds at most 4 MiB); they are ${lostWords(kind)}`);
    }
    for (const held of this.heldLines) {
      if (held.install) {
        console.error(this.installLineLost(held.install, 'was refused by the disk', kind));
      } else {
        console.error(`[PremiumManager] The audit line ${held.entry.action} (${auditWho(held.entry)}, ${held.entry.timestamp}) was refused by the disk and is ${lostWords(kind)}`);
      }
    }
  }

  private installLineLost(install: InstallLine, what: string, kind: StopKind): string {
    const head = `[PremiumManager] The audit line subscription.install.paid (${auditWho(install.entry)}, subscription ${install.providerSubId ?? install.entry.subscriptionId}) ${what} ${beforeWords(kind)}`;
    const json = install.line.trimEnd();
    return install.webhook
      ? `${head}; the webhook was answered 503, and the provider's next delivery of it writes this line, or, when the subscription's own save was lost too, installs the subscription again under a new id with its own line: ${json}`
      : `${head} and is lost: ${json}`;
  }

  /** An install line whose bytes may be in the file: the disk did not confirm them, or a write of them was cut. */
  private installLineUnsure(install: InstallLine, fate: 'unconfirmed' | 'written', kind: StopKind): string {
    const head = `[PremiumManager] The audit line subscription.install.paid (${auditWho(install.entry)}, subscription ${install.providerSubId ?? install.entry.subscriptionId})`;
    const why = chainWhy(install.ticket);
    const what = fate === 'unconfirmed'
      ? why
        ? `is in the file and synced, but ${why}; can't confirm whether it is stored`
        : 'is in the file, but the disk did not confirm its sync; can\'t confirm whether it is stored'
      : `was being written ${beforeWords(kind)}; can't confirm whether it is stored`;
    const webhook = install.webhook
      ? '; the webhook was answered 503, and if the line is not stored, the provider\'s next delivery of it writes it, or, when the subscription\'s own save was lost too, installs the subscription again under a new id with its own line'
      : '';
    return `${head} ${what}${webhook}: ${install.line.trimEnd()}`;
  }

  private marksLanded(): boolean {
    return !!this.marksTicket && landed(this.marksTicket);
  }

  /**
   * After the exit drain: when a save carrying the replay's marks landed in the drain, its buffered audit lines are
   * queued for one more drain pass (true); otherwise nothing is appended and the journal keeps the events.
   */
  afterDrain(): boolean {
    if (this.disposed || this.replayDropped || this.replayBuffer.length === 0 || !this.marksLanded()) return false;
    if (sharedWritesClosedLost()) return false;
    const lines = this.replayBuffer.splice(0);
    try {
      enqueueAppend(AUDIT_PATH, lines.map(l => l.line).join(''));
    } catch (error) {
      this.replayBuffer.unshift(...lines);
      console.error(`[PremiumManager] The replay's audit lines could not be queued after the exit drain (${errnoOf(error)})`);
      return false;
    }
    const ticket = fileTicket(AUDIT_PATH);
    for (const pending of lines) {
      if (pending.install) {
        pending.install.state = 'queued';
        pending.install.ticket = ticket;
      } else {
        this.afterDrainLines.push({ ...pending, ticket });
      }
    }
    return true;
  }

  /** The exit handler's lines: events, the replay and install lines that did not reach the disk (synchronous). */
  logLossesAtExit(): void {
    if (this.disposed) return;
    const kind = this.stopped ?? 'stopping';
    // Decision 47: items whose op is still open, or that no save took, are lost with the stop; an audit line whose op
    // may have committed is named as can't confirm, and one whose op landed is stored.
    for (const item of openItemsOf(this)) {
      const ticket = item.kind === 'audit' ? this.itemTickets.get(item) : undefined;
      const fate = ticket ? exitFate(ticket) : 'open';
      if (fate === 'landed') continue;
      item.drop(fate === 'open' ? { kind: 'stopped', words: stopWords(kind) } : { kind: 'unsure', words: beforeWords(kind) });
    }
    const marksLanded = this.marksLanded();
    const covered = (e: JournalEntry) => marksLanded && !!this.raisedMarks && e.n <= (this.raisedMarks[e.writer] ?? 0);
    for (const e of this.journal) {
      if ((e.ticket && landed(e.ticket)) || covered(e)) continue;
      const fate = exitFate(e.ticket);
      const head = `[PremiumManager] A ${eventWords(e.event)} was received while ${e.file} could not be read`;
      const why = chainWhy(e.ticket);
      if (fate === 'unconfirmed' && why) console.error(`${head}; its journal line is in the file and synced, but ${why}, so can't confirm whether it is stored: ${JSON.stringify(e.event)}`);
      else if (fate === 'unconfirmed') console.error(`${head}; the disk did not confirm the sync of its journal line, so can't confirm whether it is stored: ${JSON.stringify(e.event)}`);
      else if (fate === 'written') console.error(`${head}; its journal line was being written ${beforeWords(kind)}, so can't confirm whether it is stored: ${JSON.stringify(e.event)}`);
      else console.error(`${head} and is ${lostWords(kind)}: ${JSON.stringify(e.event)}`);
    }
    if (this.replayStarted && !marksLanded) {
      const handed = this.replayHanded > 0 ? ` (member notices of the ${this.replayHanded} already handed may go out twice)` : '';
      console.error(`[PremiumManager] The stop came before the kept provider events were saved; they stay in premium-tiers.events.jsonl, and the next normal start of the bot applies them${handed}`);
    }
    for (const install of this.installLines.values()) {
      if (install.state === 'queued' && install.ticket && !landed(install.ticket)) {
        const fate = exitFate(install.ticket);
        console.error(fate === 'unconfirmed' || fate === 'written' ? this.installLineUnsure(install, fate, kind) : this.installLineLost(install, 'did not reach the disk', kind));
      }
    }
    if (!marksLanded) return;
    for (const pending of [...this.replayBuffer, ...this.afterDrainLines]) {
      if (pending.install || (pending.ticket && landed(pending.ticket))) {
        if (pending.install && pending.install.state === 'buffered') console.error(this.installLineLost(pending.install, 'did not reach the disk', kind));
        continue;
      }
      const fate = exitFate(pending.ticket);
      const head = `[PremiumManager] The audit line ${pending.entry.action} (${auditWho(pending.entry)}, ${pending.entry.timestamp})`;
      const why = chainWhy(pending.ticket);
      if (fate === 'unconfirmed' && why) console.error(`${head} is in the file and synced, but ${why}; can't confirm whether it is stored: ${pending.line.trimEnd()}`);
      else if (fate === 'unconfirmed') console.error(`${head} is in the file, but the disk did not confirm its sync; can't confirm whether it is stored: ${pending.line.trimEnd()}`);
      else if (fate === 'written') console.error(`${head} was being written ${beforeWords(kind)}; can't confirm whether it is stored: ${pending.line.trimEnd()}`);
      else console.error(`${head} did not reach the disk ${beforeWords(kind)} and is lost: ${pending.line.trimEnd()}`);
    }
  }

  // ============================================================================
  // EVENT JOURNAL AND REPLAY (bot process)
  // ============================================================================

  private refuseEvent(event: ProviderEvent, kind: StopKind): void {
    recordRefusal(stopCause(kind), PREMIUM_DOC);
    const ledger = currentLedger();
    const ended = ledger ? this.endedReplays.get(ledger) : undefined;
    if (ended && !(ended.left && this.marksLanded())) {
      const again = `the next normal start of the bot applies that provider event again${ended.fromMemory ? ' unless an exit line names it as lost' : ''}`;
      const fate = ended.left
        ? `. If an exit line says the kept provider events stay in premium-tiers.events.jsonl, ${again}; otherwise this event is lost`
        : `; the kept provider events were not saved, so ${again}`;
      console.error(`[PremiumManager] A ${eventWords(event)}, caused by applying a kept provider event, was not applied: ${stopWords(kind)}${fate}: ${JSON.stringify(event)}`);
      return;
    }
    const ending = isPaymentLedger(ledger)
      ? "the request that raised it is answered as not saved, and a webhook's provider sends it again"
      : 'it is lost';
    console.error(`[PremiumManager] A ${eventWords(event)} was not applied: ${stopWords(kind)}; ${ending}: ${JSON.stringify(event)}`);
  }

  private journalEvent(event: ProviderEvent): void {
    if (this.sharedBackend()) {
      this.journalSharedEvent(event);
      return;
    }
    const entry: JournalEntry = { writer: writerId, n: ++journalSeq, event, file: this.unreadable?.file ?? this.episodeFile };
    const line = JSON.stringify({ writer: entry.writer, n: entry.n, event }) + '\n';
    let refused: string | null = null;
    try {
      const result = appendDataTracked(JOURNAL_FILE, { scope: 'global' }, line);
      if (result.outcome === 'appended' && result.ticket.kind === 'file') entry.ticket = result.ticket;
      else refused = result.outcome === 'refused' ? result.cause : result.outcome;
    } catch (error) {
      refused = error instanceof DataBackendUnavailableError ? error.causeKey : errnoOf(error);
    }
    this.journal.push(entry);
    const why = this.unreadable ? `${this.unreadable.file} cannot be read` : 'premium applies the provider events it kept';
    console.warn(refused
      ? `[PremiumManager] A ${eventWords(event)} arrived while ${why}; its line in premium-tiers.events.jsonl was refused (${refused}), so it is kept in memory only and applied once premium runs normally`
      : `[PremiumManager] A ${eventWords(event)} arrived while ${why}; it is kept in premium-tiers.events.jsonl and applied once premium runs normally`);
  }

  private queueJournalDelete(): void {
    const failed = (why: string) => console.error(`[PremiumManager] premium-tiers.events.jsonl could not be deleted (${why}); eventsApplied covers its lines, and the next start deletes it`);
    outsideLedgers(() => {
      try {
        const result = deleteDataTracked(JOURNAL_FILE, { scope: 'global' });
        if (result.outcome === 'refused') failed(result.cause);
        else if (result.outcome === 'frozen') failed('frozen');
      } catch (error) {
        failed(error instanceof DataBackendUnavailableError ? error.causeKey : errnoOf(error));
      }
    });
  }

  /** Starts the replay once a load left it waiting and startPremiumTickers() ran in this process. */
  startReplayIfReady(): void {
    if (this.replay !== 'waiting' || !tickersStarted || this.stopped || this.disposed) return;
    this.replay = 'running';
    this.replayStarted = true;
    this.replayDropped = false;
    this.replayBuffer = [];
    this.replayHanded = 0;
    outsideLedgers(() => {
      void this.work.track(REPLAY_WORK, Promise.resolve().then(() => runSealed('console', null, 'premium', ledger => this.runReplay(ledger))));
    });
  }

  /**
   * Decision 40: reads the journal key's lines (10 s) and NB4's liveness test of each other process that wrote one. The
   * bot's pass (fromPass) also starts the replay of lines whose writer is no longer live (decision 54, Q14): it drops the
   * loaded cache and loads it again in a console ledger, and that load finds the lines pending.
   */
  async readSharedJournal(fromPass: boolean): Promise<{ ok: true } | { ok: false; cause: string }> {
    if (!this.sharedBackend()) return { ok: true };
    const read = await readJournal();
    if (!read.ok) return read;
    const lines: SharedJournalLine[] = [];
    for (const row of read.lines) {
      let parsed: any;
      try {
        parsed = JSON.parse(row.line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed.writer !== 'string' || typeof parsed.n !== 'number' || !parsed.event || typeof parsed.event.type !== 'string') continue;
      lines.push({
        id: row.id,
        writer: parsed.writer,
        n: parsed.n,
        event: parsed.event,
        node: typeof parsed.node === 'string' ? parsed.node : undefined,
        nodeName: typeof parsed.nodeName === 'string' ? parsed.nodeName : undefined,
        live: false,
        takeoverSeconds: null,
      });
    }
    const others = [...new Set(lines.map(l => l.writer).filter(w => w !== processId()))];
    if (others.length > 0) {
      const pool = rowBackend();
      if (!pool?.sharedSelect) return { ok: false, cause: "this process has no connection to the bot's database" };
      try {
        const res = await pool.sharedSelect(LIVE_SQL, [others], READ_BOUND_MS);
        const byWriter = new Map(res.rows.map(r => [String(r.process_id), r]));
        for (const l of lines) {
          const row = byWriter.get(l.writer);
          if (!row) continue;
          l.live = row.live === true;
          l.takeoverSeconds = Number(row.takeover_seconds);
        }
      } catch (error) {
        return { ok: false, cause: error instanceof Error ? error.message : String(error) };
      }
    }
    this.sharedJournal = lines;
    if (fromPass && isBotProcess() && this.configLoaded && !this.replay && !this.stopped && !this.disposed) {
      const marks = this.config.eventsApplied ?? {};
      if (this.replayableLines().some(l => l.n > (marks[l.writer] ?? 0))) {
        this.invalidate();
        outsideLedgers(() => {
          void runSealed('console', null, 'premium', async () => {
            this.ensureLoaded();
          });
        });
      }
    }
    return { ok: true };
  }

  /**
   * The journal lines this bot replays (decision 40): those of this machine's earlier processes, and those of a writer
   * that is not live by NB4's test. This process's own lines are its in-memory journal.
   */
  private replayableLines(): SharedJournalLine[] {
    const self = processId();
    const node = getNodeId();
    return this.sharedJournal.filter(l => l.writer !== self && (l.node === node || !l.live));
  }

  /** Decision 40's refusal while another machine's journal lines are pending; NB10's texts for this machine's. */
  private foreignJournalText(): string | null {
    const marks = this.config.eventsApplied ?? {};
    const node = getNodeId();
    const pending = this.sharedJournal.filter(l => l.writer !== processId() && l.n > (marks[l.writer] ?? 0));
    const foreign = pending.find(l => l.node !== node && l.takeoverSeconds !== null && (l.live || !isBotProcess()));
    if (foreign) {
      const name = foreign.nodeName ?? foreign.node ?? foreign.writer;
      return `Premium holds provider events that ${name} received while premium-tiers.json could not be read there; nothing was saved. The bot on ${name} applies them once it runs normally (any bot does once that one has been stopped for ${foreign.takeoverSeconds} s); try again then.`;
    }
    if (!isBotProcess() && pending.length > 0) {
      return 'Premium holds provider events the bot has not applied yet (premium-tiers.events.jsonl); nothing was saved. Start the bot to apply them, then try again.';
    }
    return null;
  }

  /** Decision 40: a provider event kept as a line of the journal key, with the id this process minted for it. */
  private journalSharedEvent(event: ProviderEvent): void {
    const entry: JournalEntry = { writer: processId(), n: ++journalSeq, event, file: this.unreadable?.file ?? this.episodeFile, id: crypto.randomUUID() };
    const line = JSON.stringify({ writer: entry.writer, node: getNodeId(), nodeName: getNodeName(), n: entry.n, event });
    entry.ticket = appendLine(JOURNAL_KEY, line, entry.id);
    recordTicket(entry.ticket);
    this.journal.push(entry);
    const why = this.unreadable ? `${this.unreadable.file} cannot be read` : 'premium applies the provider events it kept';
    console.warn(`[PremiumManager] A ${eventWords(event)} arrived while ${why}; it is kept in premium-tiers.events.jsonl and applied once premium runs normally`);
  }

  /** Decision 40: the journal lines a landed save's marks cover, deleted outside the ledgers. */
  private deleteJournalLines(ids: string[]): void {
    if (ids.length === 0) return;
    const gone = new Set(ids);
    this.sharedJournal = this.sharedJournal.filter(l => !gone.has(l.id));
    outsideLedgers(() => deleteLines(JOURNAL_KEY, ids));
  }

  private journalFromDisk(): JournalLine[] {
    if (this.sharedBackend()) return this.replayableLines();
    const raw = readRawStrict(JOURNAL_PATH);
    if (raw === null) return [];
    const { lines, bad } = parseJournal(raw);
    for (const text of bad) console.error(`[PremiumManager] Skipped a line of premium-tiers.events.jsonl that cannot be read (cut short or damaged): ${text}`);
    const seen = new Set<string>();
    const out: JournalLine[] = [];
    for (const line of lines) {
      if (line.writer === writerId) continue;
      const key = `${line.writer}|${line.n}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
    return out;
  }

  private dropReplay(): void {
    this.replayDropped = true;
    // Decision 75: the replay's carry is dropped with no log; the journal keeps its entries.
    forgetItems(this.replayCarry.splice(0));
    for (const resolve of this.replayWaits.splice(0)) resolve(Promise.resolve({ refused: this.stopped ? stopCause(this.stopped) : 'io' }));
    for (const pending of this.replayBuffer) {
      if (pending.install) this.installLines.delete(pending.entry.subscriptionId!);
    }
    this.replayBuffer = [];
  }

  private async runReplay(ledger: WriteLedger): Promise<void> {
    this.replayLedgers.add(ledger);
    const base = { ...(this.config.eventsApplied ?? {}) };
    const reached: Record<string, number> = {};
    let left = false;
    let fromMemory = false;
    try {
      const disk = this.journalFromDisk();
      let d = 0;
      let m = 0;
      for (;;) {
        if (this.stopped) {
          this.dropReplay();
          return;
        }
        const onDisk = d < disk.length;
        const next: JournalLine | undefined = onDisk ? disk[d++] : m < this.journal.length ? this.journal[m++] : undefined;
        if (!next) break;
        reached[next.writer] = Math.max(reached[next.writer] ?? 0, next.n);
        if (next.n <= (base[next.writer] ?? 0)) continue;
        if (!onDisk) fromMemory = true;
        this.replayHanded += 1;
        try {
          this.handleEvent(next.event);
        } catch (error) {
          console.error(`[PremiumManager] The journaled ${eventWords(next.event)} could not be applied (${error instanceof Error ? error.message : String(error)}) and is skipped: ${JSON.stringify(next.event)}`);
        }
        await this.settled(ledger);
      }
      await this.settled(ledger);
      if (this.stopped) {
        this.dropReplay();
        return;
      }
      const marks = { ...(this.config.eventsApplied ?? {}) };
      if (this.replayHanded > 0) {
        for (const [writer, n] of Object.entries(reached)) {
          if (n > (marks[writer] ?? 0)) marks[writer] = n;
        }
      }
      this.config.eventsApplied = marks;
      this.raisedMarks = marks;
      this.setMarksTicket(null);
      this.replay = null;
      left = true;
      this.replayLineIds = disk.map(l => l.id).filter((id): id is string => typeof id === 'string');
      const op = this.writeCache(this.replayCarry.splice(0));
      const outcome = op?.outcome ?? Promise.resolve<SaveOutcome>(op ? 'landed' : { refused: this.lastRefusal ?? 'io' });
      for (const resolve of this.replayWaits.splice(0)) resolve(outcome);
      this.watchMarks();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!left) {
        console.error(`[PremiumManager] The replay of premium-tiers.events.jsonl failed (${message}); the journal stays and is replayed at the next load`);
        this.dropReplay();
        this.replay = null;
        this.raisedMarks = null;
        this.becomeUnreadable(JOURNAL_FILE, message);
      } else {
        console.error(`[PremiumManager] The replay's save step failed (${message})`);
      }
    } finally {
      this.replayLedgers.delete(ledger);
      this.endedReplays.set(ledger, { left, fromMemory });
    }
  }

  /**
   * The ticket of the save that carries the replay's marks. While one is set and its lines are not written, premium
   * counts them as open work (ruling G8-14); with none set no save of them is in flight, and the journal keeps the events.
   */
  private setMarksTicket(ticket: FileTicket | RowTicket | null): void {
    this.marksTicket = ticket;
    this.endMarksWork?.();
    this.endMarksWork = ticket ? this.work.begin(MARKS_WORK) : null;
  }

  /** Waits, outside any ledger, for a save carrying the replay's marks to land; then appends its lines and deletes the journal. */
  private watchMarks(): void {
    outsideLedgers(() => {
      void (async () => {
        while (!this.stopped && !this.disposed) {
          const ticket = this.marksTicket;
          if (ticket && landed(ticket)) {
            this.onMarksLanded();
            return;
          }
          if (!ticket) {
            await sleepOutside(WATCH_IDLE_MS);
            continue;
          }
          if (ticket.kind === 'row') {
            const settled = await rowOutcome(ticket);
            if (settled !== 'landed' && this.marksTicket === ticket) this.setMarksTicket(null);
            if (settled === 'landed') continue;
            await sleepOutside(WATCH_IDLE_MS);
            continue;
          }
          const answer = await confirmFile(ticket, CONFIRM_MS);
          if (answer === 'ok') continue;
          if (answer === 'unavailable' && !landed(ticket) && this.marksTicket === ticket) this.setMarksTicket(null);
          await sleepOutside(WATCH_IDLE_MS);
        }
      })().catch(error => {
        console.error(`[PremiumManager] The watch for the replay's save failed (${error instanceof Error ? error.message : String(error)})`);
      }).finally(() => {
        this.endMarksWork?.();
        this.endMarksWork = null;
      });
    });
  }

  private onMarksLanded(): void {
    const marks = this.raisedMarks ?? {};
    const coveredOwn = this.journal.filter(e => e.n <= (marks[e.writer] ?? 0) && e.id).map(e => e.id!);
    this.journal = this.journal.filter(e => e.n > (marks[e.writer] ?? 0));
    if (this.stopped) return;
    try {
      const lines = this.replayBuffer.splice(0);
      outsideLedgers(() => {
        for (const pending of lines) this.placeLine(pending);
        if (this.sharedBackend()) {
          this.deleteJournalLines([...this.replayLineIds.splice(0), ...coveredOwn]);
        } else if (this.journal.length === 0) {
          this.queueJournalDelete();
        }
      });
    } catch (error) {
      console.error(`[PremiumManager] The append of the replay's audit lines failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  /** Whether the final stop step or a deposition stopped this cache. */
  isStopped(): boolean {
    return this.stopped !== null;
  }

  cacheState(): 'normal' | 'unreadable' | 'replaying' {
    return this.unreadable ? 'unreadable' : this.replay ? 'replaying' : 'normal';
  }

  /**
   * Every member notice goes through here (decisions 63 and 64): with `{ carry }` it is sent once the op of the save
   * that takes the carry landed; standalone at once. After the stop or a deposition none is sent, and each is logged.
   * A follow-up that records the outcome goes in `after`: the notice is premium's open work until it ran (G8-14).
   */
  private notify(holder: HolderKey, kind: NotificationType, payload: NotificationPayload, link: Link, after?: (outcome: NotifyOutcome) => void): Promise<NotifyOutcome> {
    const outcome = this.stopped || 'standalone' in link ? this.sendNotice(holder, kind, payload) : new Promise<NotifyOutcome>(resolve => {
      link.carry.items.push(makeItem({
        kind: 'notice',
        id: crypto.randomUUID(),
        owner: this,
        run: () => this.sendNotice(holder, kind, payload).then(resolve),
        drop: how => {
          const cause = how.kind === 'refused'
            ? `the change it announces was not saved (${how.words})`
            : how.kind === 'unconfirmed' ? "can't confirm that the change it announces was saved" : how.words;
          const told = how.kind === 'unconfirmed' ? `${cause} (the database's answer was lost)` : cause;
          console.error(`[PremiumManager] The ${kind} notice for ${holderWords(holder)} was not sent: ${told}`);
          resolve({ delivered: false, cause });
        },
        forget: () => resolve({ delivered: false, cause: 'the change it announces was not saved' }),
      }));
    });
    return this.work.track(NOTICE_WORK, after ? outcome.then(o => { after(o); return o; }) : outcome);
  }

  private sendNotice(holder: HolderKey, kind: NotificationType, payload: NotificationPayload): Promise<NotifyOutcome> {
    if (this.stopped) {
      console.error(`[PremiumManager] The ${kind} notice for ${holderWords(holder)} was not sent: ${stopWords(this.stopped)}`);
      return Promise.resolve({ delivered: false, cause: stopWords(this.stopped) });
    }
    return dispatchPremiumNotification(holder, kind, payload);
  }

  /**
   * Read the audit log with optional filters. Returns newest-first up to
   * `limit` entries (default 500, hard cap 5000 to keep responses bounded).
   * Reads the entire file synchronously - acceptable while the log is
   * append-only and the volume stays in admin-action territory; revisit
   * with a tail-reverse-stream if it ever grows past tens of MB.
   *
   * Bad lines are skipped silently (a partial-write or hand-edit shouldn't
   * tear down the whole viewer). Filter values are exact-match except for
   * `from` / `to` which are timestamp boundaries (inclusive).
   */
  async readAuditEntries(filters: {
    from?: string;
    to?: string;
    action?: string;
    tierId?: string;
    providerId?: string;
    holder?: string;
    subscriptionId?: string;
    limit?: number;
  } = {}): Promise<{ entries: AuditEntry[]; total: number; truncated: boolean }> {
    const limit = Math.max(1, Math.min(filters.limit ?? 500, 5000));
    let lines: string[];
    if (this.sharedBackend()) {
      // NB6 decision 8: the lines of the database in seq order (the web UI's reader pool, 10 s).
      const read = await readLines(AUDIT_KEY);
      if (!read.ok) throw new Error(read.cause);
      lines = read.lines.map(l => l.line);
    } else {
      if (!fs.existsSync(AUDIT_PATH)) {
        return { entries: [], total: 0, truncated: false };
      }
      lines = fs.readFileSync(AUDIT_PATH, 'utf-8').split('\n');
    }
    const matched: AuditEntry[] = [];
    let totalParsed = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: AuditEntry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      totalParsed++;
      if (filters.from && entry.timestamp < filters.from) continue;
      if (filters.to && entry.timestamp > filters.to) continue;
      if (filters.action && entry.action !== filters.action) continue;
      if (filters.tierId && entry.tierId !== filters.tierId) continue;
      if (filters.providerId && entry.providerId !== filters.providerId) continue;
      if (filters.holder && entry.holder !== filters.holder) continue;
      if (filters.subscriptionId && entry.subscriptionId !== filters.subscriptionId) continue;
      matched.push(entry);
    }
    matched.reverse();
    const truncated = matched.length > limit;
    return { entries: matched.slice(0, limit), total: totalParsed, truncated };
  }

  // ============================================================================
  // TIER MANAGEMENT
  // ============================================================================

  getAllTiers(kind?: HolderKind): Record<string, PremiumTier> {
    this.ensureLoaded();
    if (!kind) return { ...this.config.tiers };
    return Object.fromEntries(Object.entries(this.config.tiers).filter(([, tier]) => tierKind(tier) === kind));
  }

  /**
   * Like `getAllTiers`, but `tiers.free.overrides` is reconstructed from
   * the Global module configs (`/data/global/{module}/settings.json`)
   * instead of returned as the empty placeholder that lives on disk in
   * the new model. Used by the Premium Tiers Web UI so the Free tier
   * editor sees the host's baseline values + caps + flags.
   */
  getAllTiersWithEffectiveFree(load?: (moduleName: string) => GlobalModuleConfig): Record<string, PremiumTier> {
    this.ensureLoaded();
    const tiers: Record<string, PremiumTier> = {};
    for (const [id, t] of Object.entries(this.config.tiers)) {
      tiers[id] = { ...t, overrides: { ...t.overrides } };
    }
    if (tiers.free) {
      tiers.free = { ...tiers.free, overrides: this.getEffectiveFreeOverrides(load) };
    }
    return tiers;
  }

  /**
   * Build the legacy "Free-tier overrides" record by walking every module
   * with a settings schema and adapting each Global config into the
   * override shape (`{ _moduleEnabled?, _disabledCommands?, _hardLimits?, <key>: value }`).
   * Modules without any baseline state contribute no entry. The shape
   * matches what `tiers.free.overrides` looked like in the pre-unification
   * model, so the Web Tier UI can keep treating it uniformly.
   */
  getEffectiveFreeOverrides(load: (moduleName: string) => GlobalModuleConfig = loadGlobalModuleConfig): Record<string, Record<string, any>> {
    let modules: Array<{ name: string }> = [];
    try {
      const { getModulesWithSettings } = require('./settings/settingsDiscovery') as typeof import('./settings/settingsDiscovery');
      modules = getModulesWithSettings();
    } catch {
      return {};
    }
    const result: Record<string, Record<string, any>> = {};
    for (const { name } of modules) {
      const cfg = load(name);
      const overrides = freeBaselineFromGlobal(cfg);
      if (Object.keys(overrides).length > 0) {
        result[name] = overrides;
      }
    }
    return result;
  }

  getTier(tierId: string): PremiumTier | null {
    this.ensureLoaded();
    return this.config.tiers[tierId] || null;
  }

  setTier(tierId: string, tier: PremiumTier): boolean {
    if (this.refusedAtEntry()) return false;
    // Free is the deployment baseline; its data lives in
    // `/data/global/{module}/settings.json` and is edited via
    // `setGlobalModuleConfig` (Web global-config route) or the Discord
    // System Panel. Tier-shaped updates to Free are not supported.
    if (tierId === 'free') {
      throw new Error("Cannot edit the 'free' tier via setTier - edit Global module config via the System Panel or the global-config route instead");
    }
    const stored = this.config.tiers[tierId];
    const kind = tierKind(tier);
    if (stored && tierKind(stored) !== kind) {
      throw new Error(`A tier's kind cannot be changed: '${stored.displayName}' is a ${tierKind(stored) === 'user' ? 'user' : 'server'} tier. Make a new tier.`);
    }
    if (kind === 'user') {
      for (const [moduleName, moduleOverride] of Object.entries(tier.overrides || {})) {
        const key = Object.keys(moduleOverride || {}).find(k => k.startsWith('_'));
        if (key !== undefined) {
          throw new Error(`A user tier cannot set ${key} for ${moduleName}: module switches, command switches and limits belong to server tiers.`);
        }
      }
    }
    for (const offering of tier.offerings || []) {
      for (const link of offering?.providerLinks || []) {
        if (!link?.enabled) continue;
        const provider = getPaymentRegistry().get(link.providerId);
        if (provider && !sellsTo(provider, kind)) {
          throw new Error(`${provider.displayName} does not sell ${kindWord(kind)} subscriptions; turn its link off on offering '${offering.label}'.`);
        }
      }
    }
    const before = stored ? JSON.parse(JSON.stringify(stored)) : null;
    this.config.tiers[tierId] = {
      displayName: tier.displayName,
      priority: tier.priority,
      overrides: kind === 'user'
        ? tier.overrides || {}
        : this.pruneOverridesAgainstFree(this.sanitizeTierAgainstFree(tier.overrides || {}), before?.overrides),
      offerings: (tier.offerings || []).map(normalizeOffering),
      ...(kind === 'user' ? { kind: 'user' as const } : {}),
    };
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: before ? 'tier.update' : 'tier.create',
      tierId,
      before,
      after: this.config.tiers[tierId],
    }, { carry });
    // Notify subscribers only when the change made the tier stricter -
    // beneficial changes (more features, higher limits) don't need a DM.
    if (before && this.tierChangeIsStricter(before, this.config.tiers[tierId])) {
      const after = this.config.tiers[tierId];
      for (const holder of this.holders()) {
        const subs = this.config.subscriptions[holder];
        const onThisTier = subs.active?.tierId === tierId
          || subs.paused.some(p => p.tierId === tierId);
        if (!onThisTier) continue;
        void this.notify(holder, 'tier.config-change-affecting-subscriber', {
          tierName: after.displayName,
          details: this.kindOf(holder) === 'user'
            ? 'Some perks or limits were reduced.'
            : 'Some perks or limits were reduced. Open the subscription panel to see the latest tier contents.',
        }, { carry });
      }
    }
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /**
   * Update a module's Global / Free baseline config (values + caps + module
   * flags + disabled commands). Source of truth is
   * `/data/global/{module}/settings.json`. Edits flow through here from
   * both the Discord System Panel and the Web Premium Tiers > Free tier
   * view.
   *
   * After writing, every paid tier's `overrides[module]` is re-sanitized
   * against the new baseline. It is not pruned: a paid value equal to the
   * new baseline stays stored, so a later lower baseline cannot drag it down.
   */
  setGlobalModuleConfig(moduleName: string, partial: Partial<GlobalModuleConfig>, base?: Record<string, any>): boolean {
    this.ensureLoaded();
    if (this.stopped || this.replay || orderRefusesGlobalWrite()) {
      recordRefusal(this.stopped ? stopCause(this.stopped) : this.replay ? 'not-ready' : 'maintenance', PREMIUM_DOC);
      return false;
    }
    const ok = saveGlobalModuleConfig(moduleName, partial, base);
    if (!ok) return false;
    // The cache holds only the defaults; the next successful load replaces them.
    if (this.unreadable) {
      console.error(`[PremiumManager] Global config for ${moduleName} saved, but the paid tier cleanup did not save`);
      return true;
    }

    let changed = false;
    for (const [tierId, tier] of Object.entries(this.config.tiers)) {
      if (tierId === 'free' || tierKind(tier) === 'user') continue;
      if (!tier.overrides[moduleName]) continue;
      const sanitized = this.sanitizeTierAgainstFree({ [moduleName]: tier.overrides[moduleName] });
      if (deepEqual(sanitized[moduleName], tier.overrides[moduleName])) continue;
      changed = true;
      if (sanitized[moduleName]) {
        tier.overrides[moduleName] = sanitized[moduleName];
      } else {
        delete tier.overrides[moduleName];
      }
    }
    if (changed && !this.save()) {
      console.error(`[PremiumManager] Global config for ${moduleName} saved, but the paid tier cleanup did not save`);
    }
    return true;
  }

  /**
   * "Stricter" heuristic for tier-config-change notifications. Returns true
   * when any of these hold for `after` vs `before`:
   *   - A module override key disappears entirely
   *   - A boolean override flips true -> false
   *   - A numeric override decreases
   *   - A `_hardLimits` numeric value decreases or key disappears
   *
   * Pure additions / increases / new modules are NOT stricter and don't
   * warrant a DM. False positives are tolerable; false negatives just mean
   * the user finds out via the UI on next load.
   */
  private tierChangeIsStricter(before: PremiumTier, after: PremiumTier): boolean {
    const beforeOv = before.overrides || {};
    const afterOv = after.overrides || {};
    for (const moduleName of Object.keys(beforeOv)) {
      const beforeMod = beforeOv[moduleName];
      const afterMod = afterOv[moduleName];
      if (!afterMod) return true;
      if (!beforeMod || typeof beforeMod !== 'object') continue;
      for (const key of Object.keys(beforeMod)) {
        const b = (beforeMod as any)[key];
        const a = (afterMod as any)[key];
        if (a === undefined) return true;
        if (typeof b === 'boolean' && typeof a === 'boolean' && b === true && a === false) return true;
        if (typeof b === 'number' && typeof a === 'number' && a < b) return true;
        if (key === '_hardLimits' && b && typeof b === 'object' && a && typeof a === 'object') {
          for (const limitKey of Object.keys(b)) {
            const bl = (b as any)[limitKey];
            const al = (a as any)[limitKey];
            if (al === undefined) return true;
            if (typeof bl === 'number' && typeof al === 'number' && al < bl) return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Delete a tier (cannot delete 'free'). Revokes any active or paused
   * subscriptions on that tier; resumes the next paused entry into the
   * active slot if active was on the deleted tier.
   */
  deleteTier(tierId: string): boolean {
    if (this.refusedAtEntry()) return false;

    if (tierId === 'free') {
      console.error('[PremiumManager] Cannot delete the free tier');
      return false;
    }
    const before = this.config.tiers[tierId];
    if (!before) return false;

    const carry = newCarry();
    for (const holder of this.holders()) {
      const subs = this.config.subscriptions[holder];
      const activeWasOnDeleted = subs.active?.tierId === tierId;
      if (activeWasOnDeleted) delete subs.active;
      if (subs.paused.length > 0) {
        subs.paused = subs.paused.filter(p => p.tierId !== tierId);
      }
      // Pop the next paused entry if active is now empty.
      if (!subs.active && subs.paused.length > 0) {
        this.resumeNext(holder, carry);
      }
      if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];
    }

    delete this.config.tiers[tierId];
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'tier.delete',
      tierId,
      before,
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /** Every holder with a record, as the store keys them. */
  private holders(): HolderKey[] {
    return Object.keys(this.config.subscriptions) as HolderKey[];
  }

  private kindOf(holder: HolderKey): HolderKind {
    return parseHolder(holder)?.kind === 'user' ? 'user' : 'guild';
  }

  /** A management method's holder argument: X1 for a text that is no holder key, before anything else is read. */
  private holderArg(holder: unknown): { kind: HolderKind; id: string; key: HolderKey } {
    const parsed = parseHolder(holder);
    if (!parsed) throw new Error(notHolderText(holder));
    return parsed;
  }

  /** The active subscription of a holder when it is active, not past its end, and of a tier of the holder's kind. */
  private activeOf(holder: HolderKey | null): { tierId: string; tier: PremiumTier; source: SubscriptionSource } | null {
    if (!holder) return null;
    const active = this.config.subscriptions[holder]?.active;
    if (!active || active.status !== 'active') return null;
    if (active.endDate !== null && !(Date.parse(active.endDate) > Date.now())) return null;
    const tier = this.config.tiers[active.tierId];
    if (!tier || tierKind(tier) !== this.kindOf(holder)) return null;
    return { tierId: active.tierId, tier, source: active.source };
  }

  private recordEmpty(subs: HolderSubscriptions): boolean {
    if (subs.active) return false;
    if (subs.paused.length > 0) return false;
    if (subs.notificationsChannelId) return false;
    return true;
  }

  /**
   * Look up a friendly provider display name. Falls back to the providerId
   * if the registry doesn't have it (provider unregistered after a sub was
   * installed). Returns undefined when no providerId given so callers can
   * skip the "(provider)" suffix in messages.
   */
  private providerDisplayName(providerId?: string): string | undefined {
    if (!providerId) return undefined;
    return getPaymentRegistry().get(providerId)?.displayName || providerId;
  }

  getTiersSortedByPriority(): Array<{ id: string; tier: PremiumTier }> {
    this.ensureLoaded();
    return Object.entries(this.config.tiers)
      .map(([id, tier]) => ({ id, tier }))
      .sort((a, b) => a.tier.priority - b.tier.priority);
  }

  /**
   * Strip tier-override state worse-than-Free. Direction-aware keys only:
   *   - `_moduleEnabled: false` removed when Free enables the module
   *   - `_disabledCommands` filtered to subset of Free's, unless Free disables the module entirely
   * Setting values are left alone (no general worse-than schema).
   */
  private sanitizeTierAgainstFree(
    tierOverrides: Record<string, Record<string, any>>,
  ): Record<string, Record<string, any>> {
    const result: Record<string, Record<string, any>> = {};
    for (const [moduleName, tierMod] of Object.entries(tierOverrides || {})) {
      const freeMod = freeBaselineFromGlobal(loadGlobalModuleConfig(moduleName));
      const sanitized: Record<string, any> = { ...tierMod };
      const freeModuleOff = freeMod._moduleEnabled === false;

      if (sanitized._moduleEnabled === false && !freeModuleOff) {
        delete sanitized._moduleEnabled;
      }
      if (!freeModuleOff && Array.isArray(sanitized._disabledCommands)) {
        const freeDisabled = Array.isArray(freeMod._disabledCommands) ? freeMod._disabledCommands : [];
        const allowedSet = new Set(freeDisabled);
        const filtered = sanitized._disabledCommands.filter((c: string) => allowedSet.has(c));
        if (filtered.length === 0) delete sanitized._disabledCommands;
        else sanitized._disabledCommands = filtered;
      }
      if (Object.keys(sanitized).length > 0) result[moduleName] = sanitized;
    }
    return result;
  }

  /** Drop module entries fully redundant vs Free's effective baseline. */
  private pruneOverridesAgainstFree(
    tierOverrides: Record<string, Record<string, any>>,
    stored?: Record<string, Record<string, any>>,
  ): Record<string, Record<string, any>> {
    const result: Record<string, Record<string, any>> = {};
    for (const [moduleName, tierMod] of Object.entries(tierOverrides || {})) {
      const storedMod = stored?.[moduleName];
      if (storedMod && Object.keys(tierMod).some(k => storedMod[k] !== undefined && deepEqual(storedMod[k], tierMod[k]))) {
        result[moduleName] = tierMod;
        continue;
      }
      const freeMod = freeBaselineFromGlobal(loadGlobalModuleConfig(moduleName));
      if (moduleOverrideRedundantVsFree(tierMod, freeMod)) continue;
      result[moduleName] = tierMod;
    }
    return result;
  }

  // ============================================================================
  // ACTIVATED PROVIDERS
  // ============================================================================

  getActivatedProviders(): Record<string, ActivatedProvider> {
    this.ensureLoaded();
    return { ...this.config.activatedProviders };
  }

  isProviderActivated(providerId: string): boolean {
    this.ensureLoaded();
    return !!this.config.activatedProviders[providerId];
  }

  setProviderActivation(providerId: string, activated: boolean, defaultEnabled = false): boolean {
    if (this.refusedAtEntry()) return false;
    const before = this.config.activatedProviders[providerId];
    if (!activated) {
      delete this.config.activatedProviders[providerId];
    } else {
      this.config.activatedProviders[providerId] = { defaultEnabled: !!defaultEnabled };
    }
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'provider.activation.set',
      providerId,
      before,
      after: this.config.activatedProviders[providerId],
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  // ============================================================================
  // RESOLVER
  // ============================================================================

  /**
   * Resolve the effective tier for a guild. Reads the active slot directly:
   * if it's still active and not past its endDate, return its tier. Else Free.
   */
  resolveActiveTier(guildId: string): { tierId: string; tier: PremiumTier; source: SubscriptionSource | null } {
    this.ensureLoaded();
    return this.activeOf(holderFromWire(guildId)) ?? { tierId: 'free', tier: this.config.tiers.free, source: null };
  }

  /** A user's own active tier; null for no subscription, and for a text that is not a Discord id. */
  resolveActiveUserTier(userId: string): { tierId: string; tier: PremiumTier; source: SubscriptionSource } | null {
    this.ensureLoaded();
    return this.activeOf(isDiscordId(userId) ? userHolder(userId) : null);
  }

  // ============================================================================
  // SUBSCRIPTION INSTALL / STACKING
  // ============================================================================

  /**
   * Build a PurchasedSnapshot for a Subscription record being installed now.
   * Mixes the variant returned by the provider (or cached) with the tier +
   * offering display data PM has at install time.
   */
  private buildPurchasedSnapshot(
    tier: PremiumTier,
    offering: TierOffering,
    variant: OfferingVariant | null | undefined,
    providerId?: string,
  ): PurchasedSnapshot {
    // Honor admin label overrides at snapshot time so the user's record
    // freezes the label they actually saw at sign-up. Product mode keeps
    // overrides in `productConfig.variantLabelOverrides`; Price mode bakes
    // overrides directly into the cached `OfferingVariant.label`, so the
    // raw `variant.label` is already correct in that path.
    let variantLabel = variant?.label ?? '';
    if (variant && providerId && offering?.providerLinks) {
      const link = offering.providerLinks.find(l => l.providerId === providerId);
      if (link?.mode === 'product') {
        const override = link.productConfig?.variantLabelOverrides?.[variant.variantId];
        if (override) variantLabel = override;
      }
    }
    return {
      offeringLabel: offering.label,
      variantLabel,
      amount: variant?.amount ?? 0,
      currency: variant?.currency ?? '',
      durationDays: variant?.durationDays ?? null,
      ...(variant?.trialDays !== undefined ? { trialDays: variant.trialDays } : {}),
      tierDisplayName: tier.displayName,
      tierPriority: tier.priority,
      purchasedAt: new Date().toISOString(),
    };
  }

  /**
   * Find a cached variant on an offering's provider link by variantId. Used
   * during async install when the event didn't carry a snapshot.
   */
  private findCachedVariant(
    offering: TierOffering,
    providerId: string,
    variantId: string | undefined,
  ): OfferingVariant | null {
    if (!variantId) return null;
    const link = offering.providerLinks.find(l => l.providerId === providerId);
    if (!link?.cache?.variants) return null;
    return link.cache.variants.find(v => v.variantId === variantId) || null;
  }

  /**
   * Look up a Subscription on a guild by providerSubId. Returns where it lives
   * (active vs paused index) so the caller can mutate in place.
   */
  private findSubscriptionByProviderSubId(
    subs: HolderSubscriptions,
    providerSubId: string,
  ): { sub: Subscription; location: 'active' | 'paused'; pausedIndex?: number } | null {
    if (subs.active?.providerSubId === providerSubId) {
      return { sub: subs.active, location: 'active' };
    }
    const idx = subs.paused.findIndex(p => p.providerSubId === providerSubId);
    if (idx >= 0) return { sub: subs.paused[idx], location: 'paused', pausedIndex: idx };
    return null;
  }

  private subscriptionById(holder: HolderKey, subscriptionId: string): Subscription | undefined {
    const subs = this.config.subscriptions[holder];
    if (!subs) return undefined;
    return subs.active?.id === subscriptionId ? subs.active : subs.paused.find(p => p.id === subscriptionId);
  }

  /** The holder's subscription, active or queued, that the provider knows by this id. */
  private findHeldByProviderSubId(holder: HolderKey, providerSubId: string): Subscription | null {
    const subs = this.config.subscriptions[holder];
    if (!subs) return null;
    return this.findSubscriptionByProviderSubId(subs, providerSubId)?.sub || null;
  }

  /**
   * Insertion point for both manual grants and paid installs. Routes the new
   * sub into the active slot or paused queue per the unified rules:
   *   higher priority -> active pauses, new becomes active
   *   same priority + manual -> active pauses, manual replaces (manual wins ties)
   *   same priority + paid   -> caller already rejected; defensive throw here
   *   lower priority -> insert into paused queue at correct position
   * With `started` (a provider that bills a queued subscription, sheet P6 D17), the started notice goes with a record
   * that takes the slot and the paused-by-stacking notice with one that is queued.
   */
  private async installSubscription(holder: HolderKey, incoming: Subscription, carry: Carry, opts: { boughtPaused?: true; started?: NotificationPayload } = {}): Promise<SaveOp | null> {
    const incomingTier = this.config.tiers[incoming.tierId];
    if (incomingTier && tierKind(incomingTier) !== this.kindOf(holder)) throw new Error(wrongKindText(incomingTier, this.kindOf(holder)));
    if (incoming.source === 'paid') {
      if (!isDiscordId(incoming.buyerId)) throw new Error(PURCHASE_NEEDS_BUYER);
      if (this.kindOf(holder) === 'user' && incoming.buyerId !== parseHolder(holder)?.id) throw new Error(BUYER_IS_NOT_THE_USER);
    }
    const subs = (this.config.subscriptions[holder] ??= { paused: [] });
    const incomingPriority = this.config.tiers[incoming.tierId]?.priority ?? 0;

    const active = subs.active;
    const activeAlive = active
      && active.status === 'active'
      && (active.endDate === null || Date.parse(active.endDate) > Date.now());

    if (!activeAlive) {
      // No active sub (or it's expired): incoming becomes active.
      if (active) {
        this.auditReplaced(holder, active, carry);
        delete subs.active;
      }
      subs.active = this.intoActiveSlot(incoming);
      if (opts.started) void this.notify(holder, 'paid.sub.started', opts.started, { carry });
      return this.save({ carry });
    }

    const activePriority = this.config.tiers[active!.tierId]?.priority ?? 0;

    if (incomingPriority > activePriority) {
      if (opts.started) void this.notify(holder, 'paid.sub.started', opts.started, { carry });
      return this.pauseActiveIntoQueue(holder, this.intoActiveSlot(incoming), carry);
    }

    if (incomingPriority === activePriority) {
      if (incoming.source === 'manual') {
        // Manual replaces (manual wins ties at equal priority).
        return this.pauseActiveIntoQueue(holder, incoming, carry);
      }
      // Same-priority paid: caller is expected to reject upstream.
      throw new Error(
        `You already have a '${this.config.tiers[active!.tierId]?.displayName || active!.tierId}' subscription. ` +
        `Stacking requires distinct priorities; cancel or let the existing one expire first.`,
      );
    }

    // Lower priority: insert into paused queue at correct position.
    const nowIso = new Date().toISOString();
    const paused: Subscription = {
      ...incoming,
      status: 'paused',
      pausedAt: nowIso,
      remainingDaysAtPause: incoming.endDate === null
        ? null
        : Math.max(0, Math.ceil((Date.parse(incoming.endDate) - Date.now()) / DAY_MS)),
      resumesAtHint: active!.endDate || undefined,
      updatedAt: nowIso,
    };
    subs.paused.push(paused);
    this.sortPausedQueue(subs);
    if (opts.started) {
      void this.notify(holder, 'paid.sub.paused-by-stacking', {
        tierName: opts.started.tierName,
        providerName: opts.started.providerName,
        ...billedQueueNotice(paused),
      }, { carry });
    }
    const op = this.save({ carry });

    // Best-effort provider pause for paid: the sub was just created as
    // active at the provider; we want it frozen until our resume gives
    // it new dates. A purchase the provider started paused is not paused again (decision 85).
    if (!opts.boughtPaused && paused.source === 'paid' && paused.providerId && paused.providerSubId) {
      const provider = getPaymentRegistry().get(paused.providerId);
      if (provider?.pauseSubscription && provider.capabilities.supportsPause) {
        try { await provider.pauseSubscription(paused.providerSubId, active!.endDate, paused.remainingDaysAtPause ?? null); }
        catch (err: any) {
          console.error(pauseWarning(paused, err));
        }
      }
    }
    return op;
  }

  /** The audit line of an active subscription a new one replaces without queueing it (sheet P4, C4). */
  private auditReplaced(holder: HolderKey, dropped: Subscription, carry: Carry): void {
    const ended = dropped.endDate !== null && Date.parse(dropped.endDate) <= Date.now();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: dropped.source === 'manual' ? 'subscription.revoke.manual' : 'subscription.expire.paid',
      holder,
      subscriptionId: dropped.id,
      providerId: dropped.providerId,
      metadata: {
        reason: ended ? 'replaced-after-end' : `replaced-while-${dropped.status}`,
        ...(ended ? {} : { status: dropped.status }),
        ...(dropped.providerSubId ? { providerSubId: dropped.providerSubId } : {}),
        endDate: dropped.endDate,
      },
    }, { carry });
  }

  /**
   * Decision 95: a paused Dummy sub that takes the active slot goes in as resumeNext builds a resumed sub; the Dummy
   * provider's tick writes its record active. Any other sub goes in as it came.
   */
  private intoActiveSlot(incoming: Subscription): Subscription {
    if (incoming.providerId !== 'dummy' || incoming.status !== 'paused') return incoming;
    const now = Date.now();
    const days = incoming.remainingDaysAtPause != null
      ? incoming.remainingDaysAtPause
      : incoming.endDate === null ? null : Math.max(0, Math.ceil((Date.parse(incoming.endDate) - now) / DAY_MS));
    const nowIso = new Date(now).toISOString();
    return {
      ...incoming,
      status: 'active',
      startDate: nowIso,
      endDate: days === null ? null : new Date(now + days * DAY_MS).toISOString(),
      updatedAt: nowIso,
      pausedAt: undefined,
      remainingDaysAtPause: undefined,
      resumesAtHint: undefined,
    };
  }

  /**
   * Move the currently-active subscription to the paused queue and install the replacement, saved before the
   * provider's pause is awaited. Snapshots remaining days, sorts the queue priority-desc.
   */
  private async pauseActiveIntoQueue(holder: HolderKey, replacement: Subscription, carry: Carry): Promise<SaveOp | null> {
    const subs = this.config.subscriptions[holder];
    if (!subs) return null;
    if (!subs.active) {
      subs.active = replacement;
      return this.save({ carry });
    }
    const cur = subs.active;
    const nowIso = new Date().toISOString();
    const now = Date.now();

    let remaining: number | null;
    if (cur.endDate === null) {
      remaining = null; // lifetime
    } else {
      remaining = Math.max(0, Math.ceil((Date.parse(cur.endDate) - now) / DAY_MS));
    }
    if (remaining === 0) {
      // Nothing left: drop outright instead of queueing.
      this.auditReplaced(holder, cur, carry);
      subs.active = replacement;
      return this.save({ carry });
    }

    const paused: Subscription = {
      ...cur,
      status: 'paused',
      pausedAt: nowIso,
      remainingDaysAtPause: remaining,
      updatedAt: nowIso,
    };
    subs.paused.push(paused);
    this.sortPausedQueue(subs);
    subs.active = replacement;
    const gone = paused.source === 'paid' && providerGone(paused);
    this.writeAudit({
      timestamp: nowIso,
      actor: 'admin',
      action: 'subscription.pause',
      holder,
      subscriptionId: paused.id,
      providerId: paused.providerId,
      ...(gone ? { metadata: { providerNotCalled: true } } : {}),
    }, { carry });
    if (paused.source === 'paid' && !gone) {
      void this.notify(holder, 'paid.sub.paused-by-stacking', {
        tierName: this.config.tiers[paused.tierId]?.displayName || paused.tierId,
        providerName: this.providerDisplayName(paused.providerId),
        remainingDays: paused.remainingDaysAtPause ?? null,
        ...(paused.providerMeta?.payOnce === true ? { payOnce: true } : {}),
        ...(billedWhileQueued(paused) ? billedQueueNotice(paused) : {}),
      }, { carry });
    }
    const op = this.save({ carry });

    // Best-effort provider pause for paid subs.
    if (paused.source === 'paid' && paused.providerId && paused.providerSubId) {
      const provider = getPaymentRegistry().get(paused.providerId);
      if (provider?.pauseSubscription && provider.capabilities.supportsPause) {
        try { await provider.pauseSubscription(paused.providerSubId, null, remaining); }
        catch (err: any) {
          console.error(pauseWarning(paused, err));
        }
      }
    }
    return op;
  }

  /**
   * Sort the paused queue priority-desc, with manual winning over paid at
   * equal priority (so manual resumes first when the active slot frees up).
   */
  private sortPausedQueue(subs: HolderSubscriptions): void {
    subs.paused.sort((a, b) => {
      const pa = this.config.tiers[a.tierId]?.priority ?? 0;
      const pb = this.config.tiers[b.tierId]?.priority ?? 0;
      if (pa !== pb) return pb - pa;
      if (a.source === 'manual' && b.source !== 'manual') return -1;
      if (b.source === 'manual' && a.source !== 'manual') return 1;
      return 0;
    });
  }

  /**
   * If the active slot is empty and the paused queue is non-empty, pop the
   * highest-priority entry, stamp fresh dates from its remaining-days
   * snapshot, and install as active. For paid subs, call provider.resumeSub
   * fire-and-forget (cache is authoritative; provider state catches up).
   * Its items join the caller's carry, which the caller's save takes.
   *
   * Repeats if the popped entry is itself already past its endDate (lossy
   * pauses can race expiry).
   */
  private resumeNext(holder: HolderKey, carry: Carry): void {
    const subs = this.config.subscriptions[holder];
    if (!subs) return;
    while (!subs.active && subs.paused.length > 0) {
      const next = subs.paused.shift()!;
      const nowIso = new Date().toISOString();
      const billed = billedWhileQueued(next);
      const newEndDate: string | null = billed
        ? next.endDate
        : next.remainingDaysAtPause == null
          ? null
          : new Date(Date.now() + next.remainingDaysAtPause * DAY_MS).toISOString();

      const keepsEnd = !billed && newEndDate !== null && next.source === 'paid' && !!next.providerId
        && getPaymentRegistry().get(next.providerId)?.capabilities.endsAtPaidEnd === true;
      const resumed: Subscription = {
        ...next,
        ...(keepsEnd ? { providerMeta: { ...next.providerMeta, keptEnd: newEndDate } } : {}),
        startDate: nowIso,
        endDate: newEndDate,
        status: 'active',
        updatedAt: nowIso,
        pausedAt: undefined,
        remainingDaysAtPause: undefined,
        resumesAtHint: undefined,
      };
      // Past-endDate after restoration would mean 0 remaining-days at pause:
      // skip and try the next one. Use the right action verb per source so
      // the audit trail doesn't mislabel a manual expiry as paid.
      if (resumed.endDate !== null && Date.parse(resumed.endDate) <= Date.now()) {
        this.writeAudit({
          timestamp: nowIso,
          actor: 'admin',
          action: resumed.source === 'manual'
            ? 'subscription.revoke.manual'
            : 'subscription.expire.paid',
          holder,
          subscriptionId: resumed.id,
          providerId: resumed.providerId,
          metadata: { reason: 'expired-while-queued' },
        }, { carry });
        // The user already got a "paused-by-stacking" notification when this
        // entry went into the queue; it never resumes, so close the loop with
        // an "ended" notification matching its source.
        if (resumed.source === 'manual') {
          void this.notify(holder, 'manual.grant.ended', {
            tierName: this.config.tiers[resumed.tierId]?.displayName || resumed.tierId,
          }, { carry });
        } else {
          void this.notify(holder, 'paid.sub.expired', {
            tierName: this.config.tiers[resumed.tierId]?.displayName || resumed.tierId,
            providerName: this.providerDisplayName(resumed.providerId),
          }, { carry });
        }
        continue;
      }
      subs.active = resumed;

      // Best-effort provider resume for paid subs.
      if (resumed.source === 'paid' && resumed.providerId && resumed.providerSubId) {
        const provider = getPaymentRegistry().get(resumed.providerId);
        if (provider?.resumeSubscription && provider.capabilities.supportsPause) {
          void this.work.track(RESUME_WORK, provider.resumeSubscription(resumed.providerSubId, newEndDate)).catch((err: any) => {
            console.error(err?.code === 'unconfirmed'
              ? `[PremiumManager] Can't confirm that the Dummy provider saved the resume of subscription ${resumed.providerSubId} (${err.reason}); the bot's copy holds it active. If the provider's record stays paused, the Dummy provider resumes it within about 2 minutes.`
              : `[PremiumManager] provider resumeSubscription failed for '${resumed.providerId}': ${err?.message || err}`);
          });
        }
      }
      this.writeAudit({
        timestamp: nowIso,
        actor: 'admin',
        action: 'subscription.resume',
        holder,
        subscriptionId: resumed.id,
        providerId: resumed.providerId,
      }, { carry });
      if (resumed.source === 'paid') {
        void this.notify(holder, 'paid.sub.resumed-from-queue', {
          tierName: this.config.tiers[resumed.tierId]?.displayName || resumed.tierId,
          providerName: this.providerDisplayName(resumed.providerId),
          endDate: resumed.endDate,
        }, { carry });
      }
      break;
    }
  }

  // ============================================================================
  // MANUAL SUBSCRIPTIONS
  // ============================================================================

  /**
   * Grant a manual subscription. Routes through stacking insertion: if active
   * is higher priority, manual goes to paused queue; if active is lower,
   * manual takes the active slot; same priority manual replaces (manual wins ties).
   */
  grantManual(holder: HolderKey, tierId: string, durationDays: number | null, notes?: string, grantedBy?: string): Promise<boolean> {
    return this.work.run(CHANGE_WORK, () => this.grantManualRun(holder, tierId, durationDays, notes, grantedBy));
  }

  private async grantManualRun(
    holder: HolderKey,
    tierId: string,
    durationDays: number | null,
    notes?: string,
    grantedBy?: string,
  ): Promise<boolean> {
    const who = this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    if (tierId === 'free' || !this.config.tiers[tierId]) return false;
    const tier = this.config.tiers[tierId];
    if (tierKind(tier) !== who.kind) throw new Error(wrongKindText(tier, who.kind));

    const nowIso = new Date().toISOString();
    const endDate = durationDays === null ? null : new Date(Date.now() + durationDays * DAY_MS).toISOString();

    const sub: Subscription = {
      id: newSubscriptionId(),
      tierId,
      source: 'manual',
      startDate: nowIso,
      endDate,
      autoRenew: false,
      status: 'active',
      notes,
      grantedBy,
      purchasedSnapshot: {
        offeringLabel: '',
        variantLabel: '',
        amount: 0,
        currency: '',
        durationDays,
        tierDisplayName: tier.displayName,
        tierPriority: tier.priority,
        purchasedAt: nowIso,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const carry = newCarry();
    this.writeAudit({
      timestamp: nowIso,
      actor: 'admin',
      action: 'subscription.grant.manual',
      holder,
      tierId,
      subscriptionId: sub.id,
      metadata: { durationDays, notes, grantedBy },
    }, { carry });
    void this.notify(holder, 'manual.grant.added', {
      tierName: tier.displayName,
      endDate,
      notes,
    }, { carry });
    try {
      await this.installSubscription(holder, sub, carry);
    } catch (error) {
      forgetItems(carry.items.splice(0));
      throw error;
    }
    return true;
  }

  /**
   * Add days to the active manual sub's endDate. No-op for lifetime manual.
   * Doesn't touch paused-queue manuals (those don't tick yet).
   */
  extendManual(holder: HolderKey, addDays: number): boolean {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const subs = this.config.subscriptions[holder];
    const active = subs?.active;
    if (!active || active.source !== 'manual') return false;
    if (active.endDate === null) return true;

    const before = active.endDate;
    const base = Math.max(Date.parse(active.endDate), Date.now());
    active.endDate = new Date(base + addDays * DAY_MS).toISOString();
    active.updatedAt = new Date().toISOString();
    if (active.status === 'expired' && Date.parse(active.endDate) > Date.now()) {
      active.status = 'active';
    }
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'subscription.extend.manual',
      holder,
      subscriptionId: active.id,
      metadata: { addDays, before, after: active.endDate },
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /**
   * Revoke the manual subscription entirely (active OR paused). Resumes the
   * next paused entry into the active slot if active was the manual.
   */
  revokeManual(holder: HolderKey): boolean {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const subs = this.config.subscriptions[holder];
    if (!subs) return true;

    let removed: Subscription | null = null;
    const carry = newCarry();
    if (subs.active?.source === 'manual') {
      removed = subs.active;
      delete subs.active;
      this.resumeNext(holder, carry);
    } else {
      const idx = subs.paused.findIndex(p => p.source === 'manual');
      if (idx >= 0) {
        removed = subs.paused[idx];
        subs.paused.splice(idx, 1);
      }
    }
    if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];

    if (removed) {
      this.writeAudit({
        timestamp: new Date().toISOString(),
        actor: 'admin',
        action: 'subscription.revoke.manual',
        holder,
        tierId: removed.tierId,
        subscriptionId: removed.id,
      }, { carry });
      void this.notify(holder, 'manual.grant.revoked', {
        tierName: this.config.tiers[removed.tierId]?.displayName || removed.tierId,
      }, { carry });
    }
    return this.save({ carry }) !== null;
  }

  // ============================================================================
  // PAID SUBSCRIPTIONS
  // ============================================================================

  /**
   * Initiate a paid subscription. Sync providers (Dummy) install inline;
   * async providers (Stripe / PayPal) return a redirect/handoff URL and
   * install via `subscription.created` after the webhook arrives.
   */
  initiatePaidSubscription(
    holder: HolderKey,
    tierId: string,
    offeringId: string,
    opts: { providerId: string; variantId: string; couponCode?: string; buyerId: string; autoRenewOptOut?: boolean; buyerSignedIn?: boolean },
  ): Promise<InitiateResult> {
    return this.work.run(CHANGE_WORK, () => this.initiatePaidRun(holder, tierId, offeringId, opts));
  }

  private async initiatePaidRun(
    holder: HolderKey,
    tierId: string,
    offeringId: string,
    opts: { providerId: string; variantId: string; couponCode?: string; buyerId: string; autoRenewOptOut?: boolean; buyerSignedIn?: boolean },
  ): Promise<InitiateResult> {
    const who = this.holderArg(holder);
    if (this.refusedAtEntry()) throw new Error(this.refusalText());
    const tier = this.config.tiers[tierId];
    if (!tier) throw new Error(`Tier '${tierId}' does not exist`);
    if (tierId === 'free') throw new Error('Cannot subscribe to the free tier');
    if (tierKind(tier) !== who.kind) throw new Error(wrongKindText(tier, who.kind));

    const offering = tier.offerings.find(o => o.id === offeringId);
    if (!offering) throw new Error(`Offering '${offeringId}' not found on tier '${tierId}'`);

    const providerId = opts.providerId;
    if (!providerId) throw new Error('providerId is required');
    if (!opts.variantId) throw new Error('variantId is required');

    const link = offering.providerLinks.find(l => l.providerId === providerId);
    if (!link || !link.enabled) {
      throw new Error(`Offering '${offeringId}' is not available through provider '${providerId}'`);
    }
    if (!this.isProviderActivated(providerId)) {
      throw new Error(`Provider '${providerId}' is not activated system-wide`);
    }

    const registry = getPaymentRegistry();
    const provider = registry.get(providerId);
    if (!provider) throw new Error(`Provider '${providerId}' is not registered`);
    if (!sellsTo(provider, who.kind)) throw new Error(doesNotSellText(provider.displayName, who.kind));
    if (!provider.isConfigured()) throw new Error(`Provider '${providerId}' is not configured`);
    if (!provider.capabilities.canInitiatePurchase) {
      throw new Error(`Provider '${providerId}' cannot initiate purchase server-side`);
    }

    const buyerId = opts.buyerId;
    if (!isDiscordId(buyerId)) throw new Error(PURCHASE_NEEDS_BUYER);
    if (who.kind === 'user' && buyerId !== who.id) throw new Error(BUYER_IS_NOT_THE_USER);

    if (!linkSells(link, opts.variantId)) throw new Error(`Offering '${offering.label}' does not sell variant '${opts.variantId}' through ${provider.displayName}.`);

    // Pre-flight orphan check: refuse if the provider already has an
    // unknown sub for this holder.
    if (!!provider.listSubscriptionsFor) {
      try {
        const orphans = await provider.listSubscriptionsFor!(holder);
        const known = this.knownProviderSubIds(holder);
        const truly = orphans.filter(r => !known.has(`${providerId}:${r.providerSubId}`));
        if (truly.length > 0) {
          const ids = truly.map(r => r.providerSubId).join(', ');
          throw new Error(who.kind === 'user'
            ? `Provider '${providerId}' already has ${truly.length} subscription(s) for this user that aren't tracked locally (${ids}). ` +
              `They must be adopted or cancelled before a new one starts.`
            : `Provider '${providerId}' already has ${truly.length} subscription(s) for this guild that aren't tracked locally (${ids}). ` +
              `Adopt or cancel them in the Subscriptions panel before starting a new one.`,
          );
        }
      } catch (err: any) {
        if (err?.message?.startsWith(`Provider '${providerId}' already has`)) throw err;
        console.warn(`[PremiumManager] orphan pre-flight failed for '${providerId}' ${holderWords(holder)}: ${err?.message || err}`);
      }
    }

    // Coupon pre-validation via the provider (provider is source of truth).
    let couponValidation: ProviderCouponValidation | undefined;
    if (opts.couponCode) {
      if (!provider.capabilities.supportsCoupons) {
        throw new Error(`Provider '${providerId}' does not accept coupons`);
      }
      if (!provider.validateCoupon) {
        throw new Error(`Provider '${providerId}' declared coupon support but does not implement validateCoupon`);
      }
      couponValidation = await provider.validateCoupon(opts.couponCode, opts.variantId);
      if (!couponValidation.valid) {
        throw new Error(`Coupon invalid: ${couponValidation.reason || 'not accepted'}`);
      }
    }

    // Stacking conflict check: a same-priority paid entry, or an alive manual one in the active slot (installSubscription refuses both).
    const newPriority = tier.priority;
    const guildSubs = this.config.subscriptions[holder];
    const conflictingExisting = [
      guildSubs?.active,
      ...(guildSubs?.paused || []),
    ].find((s): s is Subscription => {
      if (!s) return false;
      if (s.source !== 'paid' && !(s === guildSubs?.active && s.status === 'active'
        && (s.endDate === null || Date.parse(s.endDate) > Date.now()))) return false;
      const exPriority = this.config.tiers[s.tierId]?.priority ?? 0;
      return exPriority === newPriority;
    });
    if (conflictingExisting) {
      const existingName = this.config.tiers[conflictingExisting.tierId]?.displayName || conflictingExisting.tierId;
      const newName = tier.displayName;
      const sameTier = conflictingExisting.tierId === tierId;
      if (conflictingExisting.source === 'manual') {
        throw new Error(`You already have '${existingName}' as a grant from this server's staff; a purchase at the same priority can start only after it ends or staff remove it.`);
      }
      throw new Error(
        sameTier
          ? `You already have a '${existingName}' subscription. ` +
            `Cancel or let the existing one expire first.`
          : `You already have a '${existingName}' subscription at the same priority as '${newName}'. ` +
            `Stacking requires distinct priorities: cancel or let the existing one expire first.`,
      );
    }

    // Auto-renew intent: respect variant.recurring, force-flag, opt-out.
    const variant = link.cache?.variants.find(v => v.variantId === opts.variantId)
      || (provider.fetchVariant ? await provider.fetchVariant(opts.variantId).catch(() => null) : null);
    const recurring = !!variant?.recurring;
    const autoRenewIntent = recurring
      ? (offering.forceAutoRenew ? true : !opts.autoRenewOptOut)
      : false;

    // Compute startPausedUntil if going into paused queue (lower priority than active).
    const active = guildSubs?.active;
    const activeAlive = active
      && active.status === 'active'
      && (active.endDate === null || Date.parse(active.endDate) > Date.now());
    const willGoToQueue = activeAlive && (this.config.tiers[active!.tierId]?.priority ?? 0) > newPriority;
    const startPausedUntil = willGoToQueue ? active!.endDate : undefined;

    const result = await provider.initiatePurchase({
      holder,
      buyerId,
      tierId,
      offeringId,
      variantId: opts.variantId,
      autoRenew: autoRenewIntent,
      ...(opts.autoRenewOptOut === true && !offering.forceAutoRenew ? { autoRenewOptOut: true as const } : {}),
      couponCode: opts.couponCode,
      startPausedUntil,
      ...(opts.buyerSignedIn === true ? { buyerSignedIn: true } : {}),
    });

    // Sync providers (Dummy) fill state and providerSubId; install inline.
    if (result.state && result.providerSubId) {
      const nowIso = new Date().toISOString();
      const variantSnapshot = result.variantSnapshot || variant || null;
      const sub: Subscription = {
        id: newSubscriptionId(),
        tierId,
        source: 'paid',
        offeringId,
        variantId: opts.variantId,
        providerId,
        providerSubId: result.providerSubId,
        providerMeta: result.state.meta,
        purchasedSnapshot: this.buildPurchasedSnapshot(tier, offering, variantSnapshot, providerId),
        buyerId,
        startDate: result.state.startDate,
        endDate: result.state.endDate,
        autoRenew: result.state.autoRenew,
        status: result.state.status === 'expired' ? 'expired'
          : result.state.status === 'paused' ? 'paused'
          : 'active',
        couponCode: opts.couponCode,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const carry = newCarry();
      this.writeAudit({
        timestamp: nowIso,
        actor: 'admin',
        action: 'subscription.install.paid',
        holder,
        tierId,
        offeringId,
        providerId,
        subscriptionId: sub.id,
        metadata: { variantId: opts.variantId, couponCode: opts.couponCode, buyerId },
      }, { carry }, result.providerSubId);
      void this.notify(holder, 'paid.sub.started', {
        tierName: tier.displayName,
        providerName: this.providerDisplayName(providerId),
        endDate: sub.endDate,
      }, { carry });
      try {
        await this.installSubscription(holder, sub, carry, willGoToQueue ? { boughtPaused: true } : {});
      } catch (error) {
        forgetItems(carry.items.splice(0));
        throw error;
      }
    }

    return result;
  }

  /**
   * Soft-cancel the active paid sub (autoRenew off, keeps remaining days).
   * Provider's own state is the source of truth; webhook will eventually
   * reflect the change. We propagate provider errors so the UI shows the
   * actual cause instead of a false-positive success.
   */
  cancelPaidSubscription(holder: HolderKey): Promise<boolean> {
    return this.work.run(CHANGE_WORK, () => this.cancelPaidRun(holder));
  }

  private async cancelPaidRun(holder: HolderKey): Promise<boolean> {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const active = this.config.subscriptions[holder]?.active;
    if (!active || active.source !== 'paid') return false;
    if (!active.providerId || !active.providerSubId) return false;
    const provider = getPaymentRegistry().get(active.providerId);
    if (!provider?.cancelSubscription || !provider.capabilities.supportsCancel) return false;
    const state = await provider.cancelSubscription(active.providerSubId);
    // Decisions 72 and 73: a returned state is stored at the provider; premium copies it into the sub it holds now
    // (other changes may have reloaded or removed it during the call) and its save carries the items.
    const current = this.subscriptionById(holder, active.id);
    if (state && !current) return this.saveRemovedMeanwhile(holder, active.id) === 'done';
    const carry = newCarry();
    const link: Link = state ? { carry } : { standalone: 'the provider stored the change' };
    if (state && current) this.copyProviderState(holder, current, state);
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'subscription.cancel.paid',
      holder,
      subscriptionId: active.id,
      providerId: active.providerId,
      metadata: { immediately: false },
    }, link);
    void this.notify(holder, 'paid.sub.cancelled-by-user', {
      tierName: this.config.tiers[active.tierId]?.displayName || active.tierId,
      providerName: this.providerDisplayName(active.providerId),
      endDate: (current ?? active).endDate,
    }, link);
    return state ? this.save({ carry }) !== null : true;
  }

  /** Reactivate a cancelled paid sub while still inside its active window. */
  reactivatePaidSubscription(holder: HolderKey): Promise<boolean> {
    return this.work.run(CHANGE_WORK, () => this.reactivatePaidRun(holder));
  }

  private async reactivatePaidRun(holder: HolderKey): Promise<boolean> {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const active = this.config.subscriptions[holder]?.active;
    if (!active || active.source !== 'paid') return false;
    if (!active.providerId || !active.providerSubId) return false;
    if (active.status !== 'active') return false;
    if (active.endDate !== null && Date.parse(active.endDate) <= Date.now()) return false;
    const provider = getPaymentRegistry().get(active.providerId);
    if (!provider?.reactivateSubscription || !provider.capabilities.supportsReactivate) return false;
    const state = await provider.reactivateSubscription(active.providerSubId);
    const current = this.subscriptionById(holder, active.id);
    if (state && !current) return this.saveRemovedMeanwhile(holder, active.id) === 'done';
    const carry = newCarry();
    if (state && current) this.copyProviderState(holder, current, state);
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'subscription.reactivate.paid',
      holder,
      subscriptionId: active.id,
      providerId: active.providerId,
    }, state ? { carry } : { standalone: 'the provider stored the change' });
    return state ? this.save({ carry }) !== null : true;
  }

  /**
   * Hard-cancel the active paid sub now. Loses remaining days, frees the
   * slot, resumes the next paused entry. Provider call must succeed before
   * we wipe local state.
   */
  cancelPaidSubscriptionImmediately(holder: HolderKey): Promise<boolean> {
    return this.work.run(CHANGE_WORK, async () => {
      this.holderArg(holder);
      if (this.refusedAtEntry()) return false;
      this.refuseProviderEnded(holder, this.config.subscriptions[holder]?.active);
      return (await this.cancelActiveImmediately(holder)) === 'done';
    });
  }

  /**
   * An admin's End now or queued remove of a record whose provider ends it (`endedByProviderOnly`) and follows it is
   * refused before any change, with the provider's `endedByProviderText`: the record would come back at the provider's
   * next check (sheet P6, 4.5; sheet P7, 4.7). While the provider's settings cannot be read, whether it follows the
   * record is not known, and it is refused too.
   */
  private refuseProviderEnded(holder: HolderKey, sub: Subscription | undefined): void {
    if (!sub || sub.source !== 'paid' || !sub.providerId) return;
    const provider = getPaymentRegistry().get(sub.providerId);
    if (!provider || provider.capabilities.endedByProviderOnly !== true) return;
    const follow = this.followAnswer(holder, sub);
    if (!follow.followed && follow.whyNot === 'unread') {
      throw new BeforeProviderCall(provider.capabilities.settingsUnreadText
        ?? `payment-providers/credentials.json cannot be read now, so the bot can't confirm whether ${provider.displayName} bills this subscription, and it does not end or remove it. Try again once it can be read.`);
    }
    if (!follow.followed) return;
    throw new BeforeProviderCall(provider.capabilities.endedByProviderText
      ?? `${provider.displayName} manages this subscription, so the bot cannot end or remove it.`);
  }

  /** Whether the record's provider follows it; a provider without `followsSubscription` follows every record (E13). */
  private followAnswer(holder: HolderKey, sub: Subscription): FollowAnswer {
    const provider = sub.providerId ? getPaymentRegistry().get(sub.providerId) : undefined;
    return provider?.followsSubscription ? provider.followsSubscription({ holder, providerMeta: sub.providerMeta }) : { followed: true };
  }

  private async cancelActiveImmediately(holder: HolderKey): Promise<CancelStep> {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return 'not saved';
    const active = this.config.subscriptions[holder]?.active;
    if (!active || active.source !== 'paid') return 'gone';

    const missing = active.providerId && active.providerSubId ? await this.cancelAtProvider(active.providerId, active.providerSubId) : false;
    const gone = providerGone(active);
    return this.dropCancelledSubscription(holder, active, {
      immediately: true,
      ...(missing ? { providerRecordMissing: true } : {}),
      ...(gone ? goneMetadata(active) : {}),
    }, !gone && !this.removedUnfollowed(holder, active), missing ? recordMissingLine(active.providerSubId!, holder) : undefined);
  }

  /**
   * A record of an `endedByProviderOnly` provider that the provider does not follow (sheet P6, PD16, PD19, PD19b): its
   * removal calls nothing and the provider keeps billing, so the member gets no "will not auto-renew" notice.
   */
  private removedUnfollowed(holder: HolderKey, sub: Subscription): boolean {
    const provider = sub.providerId ? getPaymentRegistry().get(sub.providerId) : undefined;
    return provider?.capabilities.endedByProviderOnly === true && !this.followAnswer(holder, sub).followed;
  }

  /**
   * A cancel now at the provider. True when the Dummy provider holds no record of the subscription (its error with the
   * code 'not-found'): the bot's copy is removed all the same (sheet P2, section 4). Any other error is thrown.
   */
  private async cancelAtProvider(providerId: string, providerSubId: string): Promise<boolean> {
    const provider = getPaymentRegistry().get(providerId);
    if (!provider?.cancelSubscription || !provider.capabilities.supportsCancel) return false;
    try {
      await provider.cancelSubscription(providerSubId, true);
      return false;
    } catch (err: any) {
      if (err?.code !== 'not-found' || providerId !== 'dummy') throw err;
      return true;
    }
  }

  /** PL1 as an item of a Postgres op: written when the op lands, and dropped with no log when it does not. */
  private landedLog(line: string): Item {
    return makeItem({
      kind: 'event',
      id: crypto.randomUUID(),
      owner: this,
      run: () => { console.warn(line); },
      drop: () => undefined,
    });
  }

  /**
   * JSON: writes the lines once the save's file ticket has landed. A ticket the disk did not take (its flush failed or
   * its write was dropped) drops them with no log.
   */
  private logWhenLanded(ticket: FileTicket, lines: string[]): void {
    if (lines.length === 0) return;
    outsideLedgers(() => {
      void (async () => {
        while (!landed(ticket)) {
          if (this.disposed) return;
          const answer = await confirmFile(ticket, CONFIRM_MS);
          if (answer === 'unavailable') return;
          if (answer !== 'ok') await sleepOutside(WATCH_IDLE_MS);
        }
        for (const line of lines) console.warn(line);
      })().catch(error => {
        console.error(`[PremiumManager] The watch for a removal's save failed (${error instanceof Error ? error.message : String(error)})`);
      });
    });
  }

  /**
   * Saves a removal. PL1 (`missingLine`) is written once the removal is stored: on Postgres when its op lands; on JSON
   * when the save's file ticket lands, for a held save the ticket of the retry that takes it.
   */
  private saveRemoval(carry: Carry, missingLine?: string): CancelStep {
    const shared = this.sharedBackend();
    if (missingLine && shared) carry.items.push(this.landedLog(missingLine));
    const op = this.save({ carry });
    if (!op) return 'not saved';
    if (missingLine && !shared) {
      if (op.ticket?.kind === 'file') this.logWhenLanded(op.ticket, [missingLine]);
      else if (!op.ticket) this.heldLogs.push(missingLine);
    }
    return 'done';
  }

  /**
   * Removes a subscription the provider has just cancelled from wherever it sits now (the active slot or the paused
   * queue), found again by id because other changes may have moved or removed it during the provider call. Gone from
   * both, the cancel took effect and another change removed it: that removal is saved again here, so its landing is
   * judged in this op's ledger; after a stop it is judged by the last save handed to the disk.
   */
  private dropCancelledSubscription(
    holder: HolderKey,
    cancelled: Subscription,
    metadata: Record<string, unknown>,
    notifyOwner: boolean,
    missingLine?: string,
  ): CancelStep {
    const subs = this.config.subscriptions[holder];
    if (!subs) return this.saveRemovedMeanwhile(holder, cancelled.id, missingLine);
    const inActive = subs.active?.id === cancelled.id;
    const at = inActive ? -1 : subs.paused.findIndex(p => p.id === cancelled.id);
    if (!inActive && at < 0) return this.saveRemovedMeanwhile(holder, cancelled.id, missingLine);
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: cancelled.source === 'manual' ? 'subscription.revoke.manual' : 'subscription.cancel.paid',
      holder,
      subscriptionId: cancelled.id,
      providerId: cancelled.providerId,
      metadata,
    }, { carry });
    if (notifyOwner) {
      void this.notify(holder, 'paid.sub.cancelled-by-user', {
        tierName: this.config.tiers[cancelled.tierId]?.displayName || cancelled.tierId,
        providerName: this.providerDisplayName(cancelled.providerId),
      }, { carry });
    }
    if (inActive) {
      delete subs.active;
      if (subs.paused.length > 0) this.resumeNext(holder, carry);
    } else {
      subs.paused.splice(at, 1);
    }
    if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];
    return this.saveRemoval(carry, missingLine);
  }

  /**
   * After the stop the other op's removal is judged by the last save this cache handed to the disk: an unlanded one is
   * waited on (a deposition's drop answers writer-lost). lastRaw changes only on an accepted save, so a removal held or
   * made only in memory still shows the subscription there and is not saved. After the stop PL1 is not written: this op
   * did not store the removal.
   */
  private saveRemovedMeanwhile(holder: HolderKey, subscriptionId: string, missingLine?: string): CancelStep {
    if (!this.stopped) return this.saveRemoval(newCarry(), missingLine);
    if (this.savedStillHolds(holder, subscriptionId)) {
      recordRefusal(stopCause(this.stopped), PREMIUM_DOC);
      return 'not saved';
    }
    if (this.lastSaveTicket && !landed(this.lastSaveTicket)) recordTicket(this.lastSaveTicket);
    return 'done';
  }

  /** True when the last saved or loaded text still holds the subscription, or that text is not known. */
  private savedStillHolds(holder: HolderKey, subscriptionId: string): boolean {
    if (typeof this.lastRaw !== 'string') return true;
    try {
      const subs = (JSON.parse(this.lastRaw) as PremiumConfig).subscriptions?.[holder];
      if (!subs) return false;
      return subs.active?.id === subscriptionId || (subs.paused ?? []).some(p => p.id === subscriptionId);
    } catch {
      return true;
    }
  }

  /**
   * Cancel a paused subscription (paid or manual) and remove it from the
   * queue. Provider call must succeed before we drop the queue entry.
   */
  cancelAndRemovePausedSubscription(holder: HolderKey, subscriptionId: string): Promise<boolean> {
    return this.work.run(CHANGE_WORK, async () => {
      this.holderArg(holder);
      if (this.refusedAtEntry()) return false;
      this.refuseProviderEnded(holder, this.config.subscriptions[holder]?.paused.find(p => p.id === subscriptionId));
      return (await this.cancelPausedStep(holder, subscriptionId)) === 'done';
    });
  }

  private async cancelPausedStep(holder: HolderKey, subscriptionId: string): Promise<CancelStep> {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return 'not saved';
    const removed = this.config.subscriptions[holder]?.paused.find(p => p.id === subscriptionId);
    if (!removed) return 'gone';

    const missing = removed.source === 'paid' && removed.providerId && removed.providerSubId
      ? await this.cancelAtProvider(removed.providerId, removed.providerSubId)
      : false;
    return this.dropCancelledSubscription(holder, removed, {
      fromPausedQueue: true,
      ...(missing ? { providerRecordMissing: true } : {}),
      ...(removed.source === 'paid' && providerGone(removed) ? goneMetadata(removed) : {}),
    }, false, missing ? recordMissingLine(removed.providerSubId!, holder) : undefined);
  }

  // ============================================================================
  // ORPHANS
  // ============================================================================

  private knownProviderSubIds(holder: HolderKey): Set<string> {
    const subs = this.config.subscriptions[holder];
    const ids = new Set<string>();
    if (subs?.active?.providerSubId && subs.active.providerId) {
      ids.add(`${subs.active.providerId}:${subs.active.providerSubId}`);
    }
    for (const p of subs?.paused || []) {
      if (p.providerSubId && p.providerId) {
        ids.add(`${p.providerId}:${p.providerSubId}`);
      }
    }
    return ids;
  }

  async findOrphansFor(holder: HolderKey): Promise<Array<{ providerId: string; ref: ProviderSubscriptionRef; plan?: AdoptPlan }>> {
    this.ensureLoaded();
    const out: Array<{ providerId: string; ref: ProviderSubscriptionRef; plan?: AdoptPlan }> = [];
    if (!parseHolder(holder)) return out;
    for (const provider of getPaymentRegistry().listAll()) {
      if (!provider.listSubscriptionsFor) continue;
      if (!provider.isConfigured()) continue;
      if (!sellsTo(provider, this.kindOf(holder))) continue;
      try {
        const refs = await provider.listSubscriptionsFor!(holder);
        this.ensureLoaded();
        const known = this.knownProviderSubIds(holder);
        const blocked = !this.configLoaded || !!this.unreadable ? this.blockedReason() : null;
        for (const ref of refs) {
          if (!known.has(`${provider.id}:${ref.providerSubId}`)) {
            const plan = !ref.metadata.tierId || !ref.metadata.offeringId ? null
              : blocked !== null ? { kind: 'refuse' as const, reason: blocked, line: `It cannot be adopted: ${blocked}.` }
              : this.adoptPlan(holder, provider.id, ref);
            out.push(plan ? { providerId: provider.id, ref, plan } : { providerId: provider.id, ref });
          }
        }
      } catch (err: any) {
        console.error(`[PremiumManager] '${provider.id}' could not list its subscriptions for ${holderWords(holder)}: ${err?.message || err}`);
      }
    }
    return out;
  }

  /** Why no orphan can be adopted while premium's cache is not loaded or its file cannot be read in this process. */
  private blockedReason(): string {
    const u = this.unreadable;
    if (!u) return CANNOT_TAKE_CHANGES;
    return u.file === JOURNAL_FILE
      ? `premium-tiers.events.jsonl cannot be read in this process (${u.cause}); make that file readable, then reload the page`
      : `premium-tiers.json cannot be read in this process (${u.cause}); fix or restore it, then reload the page`;
  }

  /**
   * NB25 decision 2's slot rule for a paid sub of this tier, as installSubscription places one: 'active' with no live
   * active sub or a higher priority, 'tie' at equal priority, 'queue' below.
   */
  private slotFor(holder: HolderKey, tierId: string): { kind: 'active' } | { kind: 'tie' | 'queue'; activeTierId: string; activeTier: string } {
    const active = this.config.subscriptions[holder]?.active;
    const alive = active
      && active.status === 'active'
      && (active.endDate === null || Date.parse(active.endDate) > Date.now());
    if (!active || !alive) return { kind: 'active' };
    const incoming = this.config.tiers[tierId]?.priority ?? 0;
    const current = this.config.tiers[active.tierId]?.priority ?? 0;
    if (incoming > current) return { kind: 'active' };
    const named = { activeTierId: active.tierId, activeTier: this.config.tiers[active.tierId]?.displayName || active.tierId };
    return incoming === current ? { kind: 'tie', ...named } : { kind: 'queue', ...named };
  }

  /** NB25 decision 2: what adopting this orphan (with tierId and offeringId metadata) does, with the card's line. */
  private adoptPlan(holder: HolderKey, providerId: string, ref: ProviderSubscriptionRef): AdoptPlan {
    const name = this.providerDisplayName(providerId) ?? providerId;
    const refuse = (reason: string): AdoptPlan => ({ kind: 'refuse', reason, line: `It cannot be adopted: ${reason}.` });
    const tierId = ref.metadata.tierId ?? '';
    const offeringId = ref.metadata.offeringId ?? '';
    const tier = this.config.tiers[tierId];
    const who = parseHolder(holder);
    const buyerId = listedBuyer(ref);
    if (buyerId === undefined) return refuse(`${name}'s record does not name the Discord user who paid; cancel it at ${name} instead`);
    if (who?.kind === 'user' && buyerId !== who.id) return refuse(`its buyer is not the user it is for; cancel it at ${name} instead`);
    if (tier && tierKind(tier) !== this.kindOf(holder)) return refuse(wrongKindText(tier, this.kindOf(holder)).replace(/\.$/, ''));
    if (ref.state.status !== 'paused') return { kind: 'install', line: `It is active at ${name}, and adopting adds it as it is.` };
    if (!tier) return refuse(`tier '${tierId}' does not exist`);
    if (!tier.offerings.some(o => o.id === offeringId)) return refuse(`tier '${tierId}' has no offering '${offeringId}'`);
    if (ref.state.resumable === false) {
      return refuse(`${name} paused it itself and the bot cannot lift that pause; resume or cancel it in the ${name} dashboard`);
    }
    const provider = getPaymentRegistry().get(providerId);
    if (!provider?.resumeSubscription || !provider.capabilities.supportsPause) {
      return refuse(`${name} cannot resume a paused subscription, so its billing would stay paused; cancel it at ${name} instead`);
    }
    const left = pausedDaysLeft(ref, Date.now());
    if (left.days === 0) return refuse(`it is paused with no paid days left; cancel it at ${name} instead`);
    const slot = this.slotFor(holder, tierId);
    if (slot.kind === 'tie') {
      return refuse(`${this.kindOf(holder) === 'user' ? 'this user' : 'the server'} already has a '${slot.activeTier}' subscription of the same priority; cancel one of them or let it end first`);
    }
    const at = left.from === 'recorded' ? left.at : undefined;
    const source = at !== undefined
      ? ` The days are the ones the bot recorded when it paused it on ${utcDate(at)}.`
      : ` The days come from ${name}'s current billing period, because the bot did not record them when it was paused.`;
    const recorded = at !== undefined ? { at } : {};
    if (slot.kind === 'queue') {
      const resumes = left.days === null ? '' : `, then resumes with ${dayWords(left.days)} left`;
      return {
        kind: 'queue', days: left.days, from: left.from, ...recorded, activeTierId: slot.activeTierId, activeTier: slot.activeTier,
        line: `Adopting queues this paused subscription behind ${slot.activeTier}; it stays paused at ${name} until its turn in the queue${resumes}.${source}`,
      };
    }
    const autoRenew = ref.state.autoRenew;
    const ending = left.days === null ? '' : autoRenew ? `; its next charge is in ${dayWords(left.days)}` : `; it ends in ${dayWords(left.days)} with no further charge`;
    return {
      kind: 'resume', days: left.days, from: left.from, ...recorded, autoRenew, call: !followsPremium(providerId),
      line: `Adopting resumes this paused subscription at ${name}${ending}.${source}`,
    };
  }

  /** NB25 decision 4's stop check: one synchronous test, the same in every process. */
  private adoptionStop(): StopKind | null {
    if (checkWriterLock().kind === 'deposed' || this.stopped === 'deposed') return 'deposed';
    if (this.stopped === 'stopping' || isStopping()) return 'stopping';
    return null;
  }

  /**
   * NB25 decision 4's reload rule after an await of an adoption: the stop check, premium's row brought up to date (its
   * applied hook drops the cache), the stop check again. Answers what refused, or null.
   */
  private async adoptionReload(): Promise<{ stop: StopKind } | { refresh: string } | null> {
    const before = this.adoptionStop();
    if (before) return { stop: before };
    const pass = { end: Promise.resolve() };
    const refreshed = await refreshShared([PREMIUM_KEY], end => { pass.end = end; });
    if (!refreshed.ok) await pass.end;
    const after = this.adoptionStop();
    if (after) return { stop: after };
    if (refreshed.ok) return null;
    return {
      refresh: refreshed.local
        ? `this machine could not write its copy of the current premium settings (${refreshed.cause})`
        : `the current premium settings could not be brought up to date from the database (${refreshed.cause})`,
    };
  }

  adoptOrphan(holder: HolderKey, providerId: string, providerSubId: string, shown?: unknown): Promise<boolean> {
    return this.work.run(CHANGE_WORK, () => this.adoptOrphanRun(holder, providerId, providerSubId, shown));
  }

  private async adoptOrphanRun(holder: HolderKey, providerId: string, providerSubId: string, shown?: unknown): Promise<boolean> {
    const who = this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const key = `${providerId}:${providerSubId}`;
    const seen = this.adoptEnded.get(key) ?? 0;
    const provider = getPaymentRegistry().get(providerId);
    if (!provider || !provider.listSubscriptionsFor) {
      throw new Error(`Provider '${providerId}' does not support orphan listing.`);
    }
    if (!sellsTo(provider, who.kind)) throw new Error(doesNotSellText(provider.displayName, who.kind));
    const refs = await provider.listSubscriptionsFor!(holder);
    const reload = await this.adoptionReload();
    if (reload && 'stop' in reload) {
      if (this.stopped) {
        this.refusedAtEntry();
        return false;
      }
      throw new Error(truthText(stopCause(reload.stop), false));
    }
    if (reload) throw new Error(`Subscription '${providerSubId}' was not adopted: ${reload.refresh}.`);
    if (this.refusedAtEntry()) return false;
    const ref = refs.find(r => r.providerSubId === providerSubId);
    if (!ref) {
      throw new Error(`Subscription '${providerSubId}' not found at '${providerId}' for ${holderWords(holder)}.`);
    }
    if (this.knownProviderSubIds(holder).has(`${providerId}:${providerSubId}`)) {
      throw new Error(`Subscription '${providerSubId}' is already in the local cache.`);
    }
    if (!ref.metadata.tierId || !ref.metadata.offeringId) {
      throw new Error(
        `Subscription '${providerSubId}' is missing tierId/offeringId metadata so the bot can't tell what to install. ` +
        `Cancel it at the provider instead.`,
      );
    }

    const running = this.adopting.get(key);
    if (running === 'adoption') {
      throw new Error(`Subscription '${providerSubId}' was not adopted: another adoption of it is already running; reload the page when it has finished.`);
    }
    if (running === 'cancel') {
      throw new Error(`Subscription '${providerSubId}' was not adopted: a cancel of it at the provider is running; reload the page when it has finished.`);
    }
    if ((this.adoptEnded.get(key) ?? 0) !== seen) {
      throw new Error(`Subscription '${providerSubId}' was not adopted: another adoption or cancel of it ended after this one started; reload the page.`);
    }
    this.adopting.set(key, 'adoption');
    try {
      const plan = this.adoptPlan(holder, providerId, ref);
      if (plan.kind === 'refuse') throw new Error(`Subscription '${providerSubId}' was not adopted: ${plan.reason}.`);
      if (!samePlan(shown, plan)) {
        throw new Error(
          `Subscription '${providerSubId}' was not adopted: what adopting it does is not what this page showed; ` +
          `the bot now says: "${plan.line}"; reload the page before adopting it.`,
        );
      }
      if (plan.kind === 'resume' && plan.call) return await this.adoptByResume(holder, providerId, ref, plan);
      const state = plan.kind === 'queue'
        ? { ...ref.state, endDate: plan.days === null ? null : new Date(Date.now() + plan.days * DAY_MS).toISOString() }
        : ref.state;
      return await this.installAdopted(holder, providerId, ref, state, false);
    } finally {
      this.adopting.delete(key);
      this.adoptEnded.set(key, (this.adoptEnded.get(key) ?? 0) + 1);
    }
  }

  /**
   * NB25 decision 4: resumes the orphan at its provider, then, after the reload rule, installs it active, answers T8
   * when another adoption holds it active, or pauses it again (T7). Nothing is awaited between the plan and the call.
   */
  private async adoptByResume(
    holder: HolderKey,
    providerId: string,
    ref: ProviderSubscriptionRef,
    plan: Extract<AdoptPlan, { kind: 'resume' }>,
  ): Promise<boolean> {
    const provider = getPaymentRegistry().get(providerId)!;
    const providerSubId = ref.providerSubId;
    const name = this.providerDisplayName(providerId) ?? providerId;
    const days = plan.days;
    const endDate = days === null ? null : new Date(Date.now() + days * DAY_MS).toISOString();
    const left = days === null ? 'with no end date' : `with ${dayWords(days)} left`;
    console.warn(`[PremiumManager] Adoption is resuming ${name} subscription ${providerSubId} for ${holderWords(holder)} ${left}.`);
    try {
      await provider.resumeSubscription!(providerSubId, endDate);
    } catch (error: any) {
      throw new Error(`Subscription '${providerSubId}' was not adopted: the resume call to ${name} failed (${error?.message || error}).`);
    }
    console.warn(`[PremiumManager] Adoption resumed ${name} subscription ${providerSubId} for ${holderWords(holder)} ${left}; the bot may not have saved it yet.`);

    const reload = await this.adoptionReload();
    this.ensureLoaded();
    const readable = this.configLoaded && !this.unreadable;
    const subs = readable ? this.config.subscriptions[holder] : undefined;
    const held = subs ? this.findSubscriptionByProviderSubId(subs, providerSubId) : null;
    if (held?.location === 'active') throw new Error(`Subscription '${providerSubId}' was not adopted: it is already in this bot's subscriptions.`);
    const tierId = ref.metadata.tierId ?? '';
    const offeringId = ref.metadata.offeringId ?? '';
    const tier = this.config.tiers[tierId];
    const slot = this.slotFor(holder, tierId);
    const reason = reload && 'stop' in reload ? stopWords(reload.stop)
      : reload ? reload.refresh
      : this.stopped ? stopWords(this.stopped)
      : !readable || this.replay ? CANNOT_TAKE_CHANGES
      : held ? 'the bot already holds it, queued behind a higher-priority subscription'
      : !tier ? `tier '${tierId}' does not exist`
      : tierKind(tier) !== this.kindOf(holder) ? `tier '${tierId}' is now a ${kindWord(tierKind(tier))} tier`
      : !tier.offerings.some(o => o.id === offeringId) ? `tier '${tierId}' has no offering '${offeringId}'`
      : slot.kind !== 'active' ? `${this.kindOf(holder) === 'user' ? 'this user' : 'the server'} now holds a '${slot.activeTier}' subscription of equal or higher priority`
      : null;
    if (reason !== null) {
      let after = ` It was paused again at ${name}.`;
      try {
        if (!provider.pauseSubscription) throw new Error(`${name} has no pause call`);
        await provider.pauseSubscription(providerSubId, null, days);
      } catch (error: any) {
        const text = error?.message || String(error);
        after = plan.autoRenew
          ? ` Pausing it again failed (${text}); unless it is paused at ${name}, it charges ${days === null ? 'on its next billing date' : `in ${dayWords(days)}`}.`
          : ` Pausing it again failed (${text}); unless it is paused at ${name}, it stays resumed${days === null ? ' with no end date' : ` and ends in ${dayWords(days)} with no further charge`}.`;
      }
      throw new Error(`Subscription '${providerSubId}' was not adopted: it was resumed at ${name}, but not installed: ${reason}.${after}`);
    }
    return this.installAdopted(holder, providerId, ref, { ...ref.state, status: 'active', startDate: new Date().toISOString(), endDate }, true);
  }

  /** Today's install of an adopted orphan with the state given; the adoption line rides its save (decision 72). */
  private async installAdopted(
    holder: HolderKey,
    providerId: string,
    ref: ProviderSubscriptionRef,
    state: ProviderSubscriptionState,
    resumed: boolean,
  ): Promise<boolean> {
    const providerSubId = ref.providerSubId;
    const tierId = ref.metadata.tierId ?? '';
    const offeringId = ref.metadata.offeringId ?? '';
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'subscription.adopt.orphan',
      holder,
      providerId,
      metadata: { providerSubId, tierId, offeringId, ...(resumed ? { resumed: true } : {}) },
    }, { carry });
    const outcome = await this.installAsyncSubscription({
      type: 'subscription.created',
      providerId,
      providerSubId,
      holder,
      buyerId: listedBuyer(ref),
      tierId,
      offeringId,
      variantId: ref.metadata.variantId,
      couponCode: ref.metadata.couponCode,
      state,
    }, { carry });
    if ('op' in outcome) return true;
    if ('refused' in outcome) return false;
    forgetItems(carry.items.splice(0));
    const why = outcome.skipped === 'tier'
      ? `tier '${tierId}' does not exist`
      : outcome.skipped === 'offering' ? `tier '${tierId}' has no offering '${offeringId}'`
      : 'why' in outcome && outcome.why ? outcome.why
      : "it is already in this bot's subscriptions";
    throw new Error(`Subscription '${providerSubId}' was not adopted: ${why}.`);
  }

  /** Whether any holder's active slot or queue holds the provider's subscription. */
  private holdsProviderSub(providerId: string, providerSubId: string): boolean {
    return Object.values(this.config.subscriptions).some(subs =>
      [subs?.active, ...(subs?.paused ?? [])].some(sub => sub?.providerId === providerId && sub.providerSubId === providerSubId));
  }

  cancelOrphan(providerId: string, providerSubId: string): Promise<boolean> {
    return this.work.run(CHANGE_WORK, () => this.cancelOrphanRun(providerId, providerSubId));
  }

  private async cancelOrphanRun(providerId: string, providerSubId: string): Promise<boolean> {
    if (this.refusedAtEntry()) return false;
    const provider = getPaymentRegistry().get(providerId);
    if (!provider) throw new BeforeProviderCall(`Provider '${providerId}' is not registered.`);
    if (!provider.cancelSubscription || !provider.capabilities.supportsCancel) {
      throw new BeforeProviderCall(`Provider '${providerId}' does not support cancellation.`);
    }
    const key = `${providerId}:${providerSubId}`;
    const running = this.adopting.get(key);
    if (running === 'adoption') {
      throw new BeforeProviderCall(`Subscription '${providerSubId}' was not cancelled: an adoption of it is running; reload the page when it has finished.`);
    }
    if (running === 'cancel') {
      throw new BeforeProviderCall(`Subscription '${providerSubId}' was not cancelled: another cancel of it is already running; reload the page when it has finished.`);
    }
    if (this.holdsProviderSub(providerId, providerSubId)) {
      throw new BeforeProviderCall(`Subscription '${providerSubId}' was not cancelled at the provider: the bot holds it as a subscription. Reload the page to see it.`);
    }
    this.adopting.set(key, 'cancel');
    try {
      await provider.cancelSubscription(providerSubId, true);
    } finally {
      this.adopting.delete(key);
      this.adoptEnded.set(key, (this.adoptEnded.get(key) ?? 0) + 1);
    }
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'subscription.cancel.orphan',
      providerId,
      metadata: { providerSubId },
    }, { standalone: 'the provider stored the cancel' });
    return true;
  }

  // ============================================================================
  // QUERY
  // ============================================================================

  /** A holder's record; an empty one for a holder with none and for a text that is no holder key. */
  getSubscriptions(holder: HolderKey): HolderSubscriptions {
    this.ensureLoaded();
    const subs = parseHolder(holder) ? this.config.subscriptions[holder] : undefined;
    return subs ? { ...subs } : { paused: [] };
  }

  /**
   * A holder's record for the dev lookup, built from new objects (sheet P6, E16): each paid subscription carries
   * `followed` and, when its provider does not follow it, `whyNot`.
   */
  getSubscriptionsFollowed(holder: HolderKey): HolderSubscriptions {
    const subs = this.getSubscriptions(holder);
    const key = parseHolder(holder)?.key;
    const mark = (sub: Subscription): Subscription => (sub.source !== 'paid' || !key ? { ...sub } : { ...sub, ...this.followAnswer(key, sub) });
    return { ...subs, ...(subs.active ? { active: mark(subs.active) } : {}), paused: subs.paused.map(mark) };
  }

  getAllSubscriptions(): Record<HolderKey, HolderSubscriptions> {
    this.ensureLoaded();
    return JSON.parse(JSON.stringify(this.config.subscriptions));
  }

  /** Read-only snapshot of one guild's subscription record (or null if none). */
  getHolderSubscriptions(holder: HolderKey): HolderSubscriptions | null {
    this.ensureLoaded();
    const subs = parseHolder(holder) ? this.config.subscriptions[holder] : undefined;
    return subs ? JSON.parse(JSON.stringify(subs)) : null;
  }

  /**
   * Set the per-guild notifications channel id (the fallback when DM to the
   * owner fails). Pass empty string / null to clear and fall back to the
   * guild's system channel. Persists immediately. Returns true on write,
   * false if the guild has no subscription record yet AND the new value
   * is empty (no point creating an empty record).
   */
  setNotificationsChannelId(holder: HolderKey, channelId: string | null): boolean {
    if (this.holderArg(holder).kind === 'user') throw new Error(NOTICES_ARE_A_SERVERS);
    if (this.refusedAtEntry()) return false;
    const next = (channelId && channelId.trim()) ? channelId.trim() : undefined;
    const subs = this.config.subscriptions[holder];
    if (!subs && !next) return false;
    if (!subs) {
      this.config.subscriptions[holder] = { paused: [], notificationsChannelId: next };
    } else if (next) {
      subs.notificationsChannelId = next;
    } else {
      delete subs.notificationsChannelId;
      if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];
    }
    return this.save() !== null;
  }

  // ============================================================================
  // OVERRIDES & FEATURE GATES (unchanged from prior model)
  // ============================================================================

  /**
   * Effective overrides for a guild + module: Global / Free baseline merged
   * with the guild's active paid tier delta (if any). Storage source for
   * the baseline is `/data/global/{module}/settings.json` (the System
   * Panel's data); paid tier deltas live in `premium-tiers.json` under
   * `tiers.{paidId}.overrides[module]`. Free guilds get baseline only.
   *
   * `_hardLimits` is merged key-by-key (paid wins on overlap). Other keys
   * (`_moduleEnabled`, `_disabledCommands`, setting values) follow the same
   * "paid wins" rule via object spread.
   */
  getTierOverrides(guildId: string, moduleName: string): Record<string, any> {
    const { tierId } = this.resolveActiveTier(guildId);
    const baseline = freeBaselineFromGlobal(loadGlobalModuleConfig(moduleName));
    if (tierId === 'free') return baseline;
    const effectiveFree = effectiveFreeModuleOverride(baseline);
    const tier = this.config.tiers[tierId];
    const tierMod = tier?.overrides?.[moduleName] || {};
    const merged: Record<string, any> = { ...effectiveFree, ...tierMod };
    if (effectiveFree._hardLimits || tierMod._hardLimits) {
      merged._hardLimits = {
        ...(effectiveFree._hardLimits || {}),
        ...(tierMod._hardLimits || {}),
      };
    }
    return merged;
  }

  getTierHardLimits(guildId: string, moduleName: string): Record<string, HardLimitOverride> {
    const overrides = this.getTierOverrides(guildId, moduleName);
    const hl = overrides._hardLimits;
    if (hl && typeof hl === 'object' && !Array.isArray(hl)) {
      return hl as Record<string, HardLimitOverride>;
    }
    return {};
  }

  /**
   * Raw paid-tier delta for a guild + module. Returns ONLY the paid tier's
   * own `overrides[moduleName]` payload (without merging the Global / Free
   * baseline). Free guilds (or guilds with no active sub) return `{}`.
   *
   * Use this when you need to distinguish "value came from the host's
   * deployment baseline" from "value came from the paid tier's delta" -
   * for example, the settings panel source-labeling in
   * `loadModuleSettings`. Most consumers want the merged result; use
   * `getTierOverrides` for that.
   */
  getPaidTierDelta(guildId: string, moduleName: string): Record<string, any> {
    const { tierId } = this.resolveActiveTier(guildId);
    if (tierId === 'free') return {};
    const tier = this.config.tiers[tierId];
    const delta = tier?.overrides?.[moduleName];
    return delta ? { ...delta } : {};
  }

  hasFeatureAccess(guildId: string, requiredPriority: number): boolean {
    const { tier } = this.resolveActiveTier(guildId);
    return tier.priority >= requiredPriority;
  }

  /** A copy of the user tier's own map for the module; no baseline and no default is merged. */
  getUserTierOverrides(userId: string, moduleName: string): Record<string, any> {
    const map = this.resolveActiveUserTier(userId)?.tier.overrides?.[moduleName];
    return map && typeof map === 'object' ? JSON.parse(JSON.stringify(map)) : {};
  }

  hasUserFeatureAccess(userId: string, requiredPriority: number): boolean {
    return (this.resolveActiveUserTier(userId)?.tier.priority ?? 0) >= requiredPriority;
  }

  hasUserFeature(userId: string, moduleName: string, featureName: string): boolean {
    const gate = this.moduleTierRequirement(moduleName)?.user;
    if (!gate || typeof gate.minPriority !== 'number') return true;
    if (!featureIsGated(gate, featureName)) return true;
    return this.hasUserFeatureAccess(userId, gate.minPriority);
  }

  private moduleTierRequirement(moduleName: string): ModuleManifest['tierRequirement'] {
    try {
      const registry = (require('./moduleRegistry') as typeof import('./moduleRegistry')).getModuleRegistry();
      return registry.getModule(moduleName)?.manifest?.tierRequirement;
    } catch {
      return undefined;
    }
  }

  hasFeature(guildId: string, moduleName: string, featureName: string): boolean {
    const tr = this.moduleTierRequirement(moduleName);
    if (!tr || typeof tr.minPriority !== 'number') return true;

    if (!featureIsGated(tr, featureName)) return true;
    return this.hasFeatureAccess(guildId, tr.minPriority);
  }

  // ============================================================================
  // PROVIDER ACCOUNT LINKS (anti-duplicate registry)
  // ============================================================================

  getAccountLink(providerId: string, externalAccountId: string): AccountLink | undefined {
    this.ensureLoaded();
    const link = this.config.providerAccountLinks[providerId]?.[externalAccountId];
    return link ? { ...link } : undefined;
  }

  linkAccount(providerId: string, externalAccountId: string, holder: HolderKey, buyerId: string): boolean {
    this.holderArg(holder);
    if (!isDiscordId(buyerId)) throw new Error(LINK_NEEDS_BUYER);
    if (this.refusedAtEntry()) return false;
    if (!this.config.providerAccountLinks[providerId]) {
      this.config.providerAccountLinks[providerId] = {};
    }
    const existing = this.config.providerAccountLinks[providerId][externalAccountId];
    if (existing) return existing.holder === holder;
    this.config.providerAccountLinks[providerId][externalAccountId] = { holder, buyerId };
    return this.save() !== null;
  }

  unlinkAccount(providerId: string, externalAccountId: string): boolean {
    if (this.refusedAtEntry()) return false;
    const links = this.config.providerAccountLinks[providerId];
    if (!links) return true;
    delete links[externalAccountId];
    if (Object.keys(links).length === 0) delete this.config.providerAccountLinks[providerId];
    return this.save() !== null;
  }

  /**
   * Moves a link to another holder in one save (sheet P7, 4.3). False, with nothing changed, when no link of that
   * account exists, its stored buyer is not `buyerId`, or premium refuses the save.
   */
  setAccountHolder(providerId: string, externalAccountId: string, buyerId: string, holder: HolderKey): boolean {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const link = this.config.providerAccountLinks[providerId]?.[externalAccountId];
    if (!link || link.buyerId !== buyerId) return false;
    if (link.holder === holder) return true;
    const was = link.holder;
    link.holder = holder;
    if (this.save() !== null) return true;
    link.holder = was;
    return false;
  }

  /**
   * Removes a holder's link for a provider, then ends the paid subscriptions it backed there (paused first, then the
   * active one), as one change (sheet P7, 4.7 and decision 4: link first). With `buyerId` the link is the one naming
   * this holder and that buyer, and only the records whose `meta.patreonUserId` is that link's account end; without
   * it, the first link naming the holder, and every paid record of the provider there. False when no such link
   * exists. A refused link save changes nothing; a step that did not save stops the change, and the op's verdict
   * answers the failure. The subscriptions are read again before each step, since other changes may move or remove
   * them meanwhile. `ended`, when given, counts the records this run ended.
   */
  unlinkProviderAccount(holder: HolderKey, providerId: string, buyerId?: string, ended?: { count: number }): Promise<boolean> {
    return this.work.run(CHANGE_WORK, () => this.unlinkProviderRun(holder, providerId, buyerId, ended));
  }

  private async unlinkProviderRun(holder: HolderKey, providerId: string, buyerId?: string, ended?: { count: number }): Promise<boolean> {
    this.holderArg(holder);
    if (this.refusedAtEntry()) return false;
    const links = this.config.providerAccountLinks[providerId] || {};
    const found = Object.entries(links).find(([, link]) => link.holder === holder && (buyerId === undefined || link.buyerId === buyerId));
    if (!found) return false;
    const [externalAccountId, link] = found;
    delete links[externalAccountId];
    if (Object.keys(links).length === 0) delete this.config.providerAccountLinks[providerId];
    if (this.save() === null) {
      (this.config.providerAccountLinks[providerId] ??= {})[externalAccountId] = link;
      return true;
    }
    const backed = (s: Subscription): boolean => s.source === 'paid' && s.providerId === providerId
      && (buyerId === undefined || String(s.providerMeta?.patreonUserId) === externalAccountId);
    const tried = new Set<string>();
    for (;;) {
      const subs = this.config.subscriptions[holder];
      const next = [...(subs?.paused || []), ...(subs?.active ? [subs.active] : [])]
        .find(s => backed(s) && s.id && !tried.has(s.id));
      if (!next) break;
      tried.add(next.id);
      const step = subs!.active?.id === next.id
        ? await this.cancelActiveImmediately(holder)
        : await this.cancelPausedStep(holder, next.id);
      if (step === 'not saved') return true;
      if (step === 'done' && ended) ended.count += 1;
    }
    return true;
  }

  // ============================================================================
  // EXPIRY CHECKER (manual layer + active-slot endDate watch)
  // ============================================================================

  startExpiryChecker(intervalMs = 60_000): void {
    if (this.expiryTimer) return;
    this.expiryTimer = setInterval(() => {
      if (isMaintenanceGateClosed()) return;
      this.ensureLoaded();
      if (this.unreadable) {
        console.warn(`[PremiumManager] Skipped the expiry check: ${this.unreadable.file} cannot be read (${this.unreadable.cause})`);
        return;
      }
      if (this.replay || this.stopped) return;
      this.checkExpiry();
      void this.processDueMigrations().catch(err => {
        console.error('[PremiumManager] processDueMigrations failed:', err);
      });
    }, intervalMs);
  }

  stopExpiryChecker(): void {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  /**
   * Walk every guild's active slot. Two passes:
   *
   * 1. **Expiry**: if active is past endDate AND it's a manual sub (paid
   *    expiries flow through provider events), expire it, pop the next
   *    paused entry into active, fire a `manual.grant.ended` notification.
   *
   * 2. **Ending-soon**: if active is a manual sub whose endDate is within
   *    the next 24 hours and we haven't already warned about this sub,
   *    fire a `manual.grant.ending-soon` notification and remember the
   *    sub id so the ticker doesn't re-warn every minute.
   *
   * The dedupe set is also pruned to drop entries whose subs are no
   * longer active anywhere; the natural cleanup point is the expiry
   * branch above and a final sweep at the end.
   */
  private checkExpiry(): void {
    this.ensureLoaded();
    if (this.cannotWrite()) return;
    let changed = false;
    const now = Date.now();
    const nowIso = new Date().toISOString();
    const ENDING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;
    const stillActiveIds = new Set<string>();
    const carry = newCarry();
    for (const holder of this.holders()) {
      const subs = this.config.subscriptions[holder];
      const active = subs.active;
      if (!active) continue;
      if (active.endDate === null) continue;
      const endMs = Date.parse(active.endDate);

      if (endMs <= now) {
        if (active.source === 'paid' && active.providerId && active.providerSubId
          && getPaymentRegistry().get(active.providerId)?.capabilities.endsAtPaidEnd === true
          && !this.inFlight.has(active.providerSubId)) {
          active.status = 'expired';
          active.updatedAt = nowIso;
          changed = true;
          this.writeAudit({
            timestamp: nowIso,
            actor: 'admin',
            action: 'subscription.expire.paid',
            holder,
            subscriptionId: active.id,
            providerId: active.providerId,
          }, { carry });
          void this.notify(holder, 'paid.sub.expired', {
            tierName: this.config.tiers[active.tierId]?.displayName || active.tierId,
            providerName: this.providerDisplayName(active.providerId),
          }, { carry });
          delete subs.active;
          if (subs.paused.length > 0) this.resumeNext(holder, carry);
          if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];
          continue;
        }
        if (active.source !== 'manual') continue; // other paid expiries via their provider's events

        const tierName = this.config.tiers[active.tierId]?.displayName || active.tierId;
        const expiredId = active.id;
        const expiredNotes = active.notes;
        active.status = 'expired';
        active.updatedAt = nowIso;
        changed = true;
        this.writeAudit({
          timestamp: nowIso,
          actor: 'admin',
          action: 'subscription.revoke.manual',
          holder,
          subscriptionId: active.id,
          metadata: { reason: 'expired' },
        }, { carry });
        void this.notify(holder, 'manual.grant.ended', {
          tierName,
          notes: expiredNotes,
        }, { carry });
        this.endingSoonNotified.delete(expiredId);
        delete subs.active;
        if (subs.paused.length > 0) this.resumeNext(holder, carry);
        if (this.recordEmpty(subs)) delete this.config.subscriptions[holder];
        continue;
      }

      // Future expiry: ending-soon window check (manual only - paid renews
      // automatically, and cancel-before-expiry already triggers its own
      // notification at cancel time).
      if (active.source !== 'manual') continue;
      stillActiveIds.add(active.id);
      if (endMs - now > ENDING_SOON_WINDOW_MS) continue;
      if (this.endingSoonNotified.has(active.id)) continue;
      this.endingSoonNotified.add(active.id);
      void this.notify(holder, 'manual.grant.ending-soon', {
        tierName: this.config.tiers[active.tierId]?.displayName || active.tierId,
        endDate: active.endDate,
      }, { standalone: 'endingSoonNotified is memory' });
    }
    // Sweep dedupe set: drop ids that no longer correspond to an active
    // manual sub anywhere (revoked, queue-pop replaced active, etc.).
    for (const id of this.endingSoonNotified) {
      if (!stillActiveIds.has(id)) this.endingSoonNotified.delete(id);
    }
    if (changed) this.save({ carry });
  }

  // ============================================================================
  // MESSAGES
  // ============================================================================

  getMessages(): PremiumMessages {
    this.ensureLoaded();
    return { ...DEFAULT_MESSAGES, ...this.config.messages };
  }

  setMessages(partial: Partial<PremiumMessages>): boolean {
    if (emptyUserBlocked(partial)) throw new Error(EMPTY_USER_BLOCKED);
    if (this.refusedAtEntry()) return false;
    const before = { ...this.config.messages };
    this.config.messages = { ...this.config.messages, ...partial };
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'message.update',
      before,
      after: this.config.messages,
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  resetMessages(): boolean {
    if (this.refusedAtEntry()) return false;
    const before = { ...this.config.messages };
    this.config.messages = { ...DEFAULT_MESSAGES };
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'message.update',
      before,
      after: this.config.messages,
      metadata: { reset: true },
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /**
   * Resolve the URL to a guild's subscription page on the bot's web-UI.
   * Returns null when WEBUI_BASE_URL is not configured - callers should
   * gracefully omit the upgrade button in that case rather than show a
   * broken link.
   */
  getGuildSubscriptionUrl(guildId: string): string | null {
    const baseUrl = (process.env.WEBUI_BASE_URL || '').trim();
    if (!baseUrl) return null;
    return `${baseUrl.replace(/\/$/, '')}/guild/${encodeURIComponent(guildId)}/subscription`;
  }

  // ============================================================================
  // FULL CONFIG (admin)
  // ============================================================================

  // ============================================================================
  // MIGRATIONS (Stage 5)
  // ============================================================================

  listMigrations(): Migration[] {
    this.ensureLoaded();
    return JSON.parse(JSON.stringify(this.config.migrations));
  }

  getMigration(migrationId: string): Migration | null {
    this.ensureLoaded();
    const m = this.config.migrations.find(x => x.id === migrationId);
    return m ? JSON.parse(JSON.stringify(m)) : null;
  }

  /** Pending migrations that affect this guild (source variant matches a
   * sub the guild owns and migration is still pending). */
  getPendingMigrationsFor(holder: HolderKey): Migration[] {
    this.ensureLoaded();
    return this.config.migrations
      .filter(m => m.status === 'pending')
      .filter(m => m.decisions.some(d => d.holder === holder))
      .map(m => JSON.parse(JSON.stringify(m)));
  }

  getMigrationSilencePolicy(): 'cancel' | 'continue' {
    this.ensureLoaded();
    return this.config.migrationSilencePolicy;
  }

  setMigrationSilencePolicy(policy: 'cancel' | 'continue'): boolean {
    if (this.refusedAtEntry()) return false;
    if (policy !== 'cancel' && policy !== 'continue') return false;
    const before = this.config.migrationSilencePolicy;
    if (before === policy) return true;
    this.config.migrationSilencePolicy = policy;
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'migration.silence-policy.set',
      before,
      after: policy,
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /**
   * Schedule a price/variant migration. Snapshots current paid subs whose
   * (providerId, sourceVariantId) matches into per-guild decision records;
   * each guild owner gets a `migration.scheduled` DM with accept/decline
   * tokens.
   *
   * Validation:
   *   - target must differ from source on at least variant
   *   - effectiveDate must parse as a future date
   *   - source variant + target variant + provider must all exist on registered offerings
   *
   * Returns the new Migration on success. Throws Error on validation failure.
   */
  async scheduleMigration(opts: {
    providerId: string;
    sourceTierId: string;
    sourceOfferingId: string;
    sourceVariantId: string;
    targetTierId: string;
    targetOfferingId: string;
    targetVariantId: string;
    effectiveDate: string;
    message: string;
    scheduledBy?: string;
  }): Promise<Migration> {
    if (this.refusedAtEntry()) throw new Error(this.refusalText());
    if (opts.sourceVariantId === opts.targetVariantId
      && opts.sourceOfferingId === opts.targetOfferingId
      && opts.sourceTierId === opts.targetTierId) {
      throw new Error('Source and target are identical; nothing to migrate.');
    }
    const eff = Date.parse(opts.effectiveDate);
    if (!Number.isFinite(eff)) throw new Error('effectiveDate is not a valid timestamp.');
    if (eff <= Date.now()) throw new Error('effectiveDate must be in the future.');

    const provider = getPaymentRegistry().get(opts.providerId);
    if (!provider) throw new Error(`Provider '${opts.providerId}' is not registered.`);
    if (!provider.capabilities.supportsPriceMigration || !provider.migrateSubscriptionPrice) {
      throw new Error(`Provider '${opts.providerId}' does not support price migration.`);
    }

    const sourceTier = this.config.tiers[opts.sourceTierId];
    const targetTier = this.config.tiers[opts.targetTierId];
    if (!sourceTier || !targetTier) throw new Error('Unknown source or target tier.');
    if (tierKind(sourceTier) === 'user' || tierKind(targetTier) === 'user') throw new Error(NO_PRICE_CHANGE_FOR_USERS);
    const sourceOffering = sourceTier.offerings.find(o => o.id === opts.sourceOfferingId);
    const targetOffering = targetTier.offerings.find(o => o.id === opts.targetOfferingId);
    if (!sourceOffering || !targetOffering) throw new Error('Unknown source or target offering.');
    if (!this.findCachedVariant(sourceOffering, opts.providerId, opts.sourceVariantId)) {
      throw new Error(`Source variant '${opts.sourceVariantId}' is not on offering '${opts.sourceOfferingId}' for provider '${opts.providerId}'.`);
    }
    if (!this.findCachedVariant(targetOffering, opts.providerId, opts.targetVariantId)) {
      throw new Error(`Target variant '${opts.targetVariantId}' is not on offering '${opts.targetOfferingId}' for provider '${opts.providerId}'.`);
    }

    const decisions: MigrationHolderDecision[] = [];
    for (const holder of this.holders()) {
      if (this.kindOf(holder) !== 'guild') continue;
      const subs = this.config.subscriptions[holder];
      const candidates: Subscription[] = [];
      if (subs.active) candidates.push(subs.active);
      candidates.push(...subs.paused);
      for (const sub of candidates) {
        if (sub.source !== 'paid') continue;
        if (sub.providerId !== opts.providerId) continue;
        if (sub.variantId !== opts.sourceVariantId) continue;
        if (!sub.providerSubId) continue;
        decisions.push({
          holder,
          subscriptionId: sub.id,
          providerSubId: sub.providerSubId,
          decision: 'pending',
        });
      }
    }

    const migration: Migration = {
      id: crypto.randomUUID(),
      providerId: opts.providerId,
      sourceTierId: opts.sourceTierId,
      sourceOfferingId: opts.sourceOfferingId,
      sourceVariantId: opts.sourceVariantId,
      targetTierId: opts.targetTierId,
      targetOfferingId: opts.targetOfferingId,
      targetVariantId: opts.targetVariantId,
      effectiveDate: opts.effectiveDate,
      message: opts.message || '',
      scheduledAt: new Date().toISOString(),
      scheduledBy: opts.scheduledBy || 'admin',
      status: 'pending',
      decisions,
    };
    this.config.migrations.push(migration);
    const carry = newCarry();
    this.writeAudit({
      timestamp: migration.scheduledAt,
      actor: migration.scheduledBy,
      action: 'migration.scheduled',
      providerId: opts.providerId,
      tierId: opts.sourceTierId,
      offeringId: opts.sourceOfferingId,
      migrationId: migration.id,
      metadata: {
        targetTierId: opts.targetTierId,
        targetOfferingId: opts.targetOfferingId,
        sourceVariantId: opts.sourceVariantId,
        targetVariantId: opts.targetVariantId,
        effectiveDate: opts.effectiveDate,
        affectedCount: decisions.length,
      },
    }, { carry });

    const notice = {
      tierName: targetTier.displayName,
      endDate: opts.effectiveDate,
      details: opts.message || `Your subscription will move from "${sourceTier.displayName}" to "${targetTier.displayName}". Open the subscription panel to accept or decline.`,
    };
    for (const d of migration.decisions) {
      void this.notify(d.holder, 'migration.scheduled', notice, { carry }, (outcome) => {
        if (outcome.delivered) this.markMigrationNotified(migration.id, d.subscriptionId, new Date().toISOString());
        else console.error(`[PremiumManager] Migration ${migration.id} request not delivered to ${holderWords(d.holder)}: ${outcome.cause}`);
      });
    }
    if (this.save({ carry }) === null) throw new Error('Failed to persist migration.');

    return JSON.parse(JSON.stringify(migration));
  }

  private markMigrationNotified(migrationId: string, subscriptionId: string, stamp: string): void {
    this.ensureLoaded();
    if (this.cannotWrite()) return;
    const migration = this.config.migrations.find(m => m.id === migrationId);
    const entry = migration?.decisions.find(d => d.subscriptionId === subscriptionId);
    if (!entry || entry.notifiedAt) return;
    entry.notifiedAt = stamp;
    if (this.save() === null) console.error(`[PremiumManager] Migration ${migrationId}: delivery to ${holderWords(entry.holder)} not recorded (save failed)`);
  }

  /**
   * Subscriber records their accept/decline. Idempotent: re-recording the
   * same decision is a no-op; flipping is allowed up until the migration
   * is applied.
   */
  recordMigrationDecision(migrationId: string, holder: HolderKey, decision: 'accepted' | 'declined'): boolean {
    // Price changes are a server's until a user has a page to decide on (sheet P1, X11): no decision exists for a user.
    if (this.holderArg(holder).kind === 'user') return false;
    if (this.refusedAtEntry()) return false;
    if (decision !== 'accepted' && decision !== 'declined') return false;
    const migration = this.config.migrations.find(m => m.id === migrationId);
    if (!migration) return false;
    if (migration.status !== 'pending') return false;
    if (this.migrating.has(migrationId)) throw new MigrationBusy();
    const entry = migration.decisions.find(d => d.holder === holder);
    if (!entry) return false;
    if (entry.decision === decision) return true;
    entry.decision = decision;
    entry.decidedAt = new Date().toISOString();
    const carry = newCarry();
    this.writeAudit({
      timestamp: entry.decidedAt,
      actor: 'guild-owner',
      action: 'migration.decision',
      holder,
      migrationId,
      metadata: { decision },
    }, { carry });
    const targetTier = this.config.tiers[migration.targetTierId];
    void this.notify(holder, decision === 'accepted' ? 'migration.accepted' : 'migration.declined', {
      tierName: targetTier?.displayName || migration.targetTierId,
      endDate: migration.effectiveDate,
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /** Cancel a scheduled migration before it applies. Decisions and the
   * migration record itself are kept (status -> 'cancelled') so the audit
   * trail and any in-flight subscriber UI can still resolve the id. */
  cancelMigration(migrationId: string): boolean {
    if (this.refusedAtEntry()) return false;
    const migration = this.config.migrations.find(m => m.id === migrationId);
    if (!migration) return false;
    if (migration.status !== 'pending') return false;
    if (this.migrating.has(migrationId)) throw new MigrationBusy();
    migration.status = 'cancelled';
    const carry = newCarry();
    this.writeAudit({
      timestamp: new Date().toISOString(),
      actor: 'admin',
      action: 'migration.cancelled',
      migrationId,
      providerId: migration.providerId,
    }, { carry });
    const ok = this.save({ carry }) !== null;
    return ok;
  }

  /**
   * Scheduler entry point. Walks pending migrations, applies any whose
   * effectiveDate has passed. Per-guild decision drives the action:
   *   accepted        -> provider.migrateSubscriptionPrice(target)
   *   declined        -> provider.cancelSubscription(soft) -> rides out
   *   pending + 'cancel'   -> same as declined
   *   pending + 'continue' -> same as accepted (host accepts compliance burden)
   *
   * Outcomes are recorded per-decision so the audit trail and viewer can
   * surface partial failures. Migration.status flips to 'applied' once
   * all decisions resolve (success or failure).
   */
  processDueMigrations(): Promise<void> {
    return this.work.run(MIGRATION_WORK, () => this.processDueRun());
  }

  private async processDueRun(): Promise<void> {
    this.ensureLoaded();
    if (this.cannotWrite() || this.migrationsRunning || this.refusedAtEntry()) return;
    const now = Date.now();
    const tried = new Set<string>();
    // Read again before each one: a migration cancelled or applied while an earlier one ran is left alone.
    const nextDue = () => this.config.migrations.find(m =>
      m.status === 'pending' && Date.parse(m.effectiveDate) <= now && !this.migrating.has(m.id) && !tried.has(m.id));
    if (!nextDue()) return;
    this.migrationsRunning = true;
    try {
      for (let migration = nextDue(); migration && !this.cannotWrite() && !orderRefusesGlobalWrite(); migration = nextDue()) {
        tried.add(migration.id);
        await this.applyMigration(migration);
      }
    } finally {
      this.migrationsRunning = false;
    }
  }

  private async applyMigration(migration: Migration): Promise<void> {
    if (this.migrating.has(migration.id) || migration.status !== 'pending' || this.cannotWrite()) return;
    if (!this.config.migrations.includes(migration)) return;
    this.migrating.add(migration.id);
    try {
      await this.applyMigrationMarked(migration);
    } finally {
      this.migrating.delete(migration.id);
    }
  }

  private async applyMigrationMarked(migration: Migration): Promise<void> {
    const provider = getPaymentRegistry().get(migration.providerId);
    if (!provider || !provider.migrateSubscriptionPrice) {
      // Provider gone since scheduling; mark cancelled rather than apply.
      migration.status = 'cancelled';
      const cancelled = newCarry();
      this.writeAudit({
        timestamp: new Date().toISOString(),
        actor: 'system',
        action: 'migration.cancelled',
        migrationId: migration.id,
        providerId: migration.providerId,
        metadata: { reason: 'provider-unavailable' },
      }, { carry: cancelled });
      this.save({ carry: cancelled });
      return;
    }
    const carry = newCarry();
    const targetTier = this.config.tiers[migration.targetTierId];
    const targetOffering = targetTier?.offerings.find(o => o.id === migration.targetOfferingId);
    const policy = this.config.migrationSilencePolicy;
    const stamp = new Date().toISOString();

    let decided = false;
    // Ruling G8-11: while the order holds no new decision is applied; those made are saved and the rest stay pending.
    const stopForOrder = (): void => {
      if (decided) this.save({ carry });
      else forgetItems(carry.items.splice(0));
    };
    for (const decision of migration.decisions) {
      if (this.cannotWrite()) {
        forgetItems(carry.items.splice(0));
        return;
      }
      if (decision.appliedAt) continue;
      if (orderRefusesGlobalWrite()) {
        stopForOrder();
        return;
      }
      const decidedEarlier = decided;
      decided = true;
      // Skip if guild lost their sub (cancelled before effective date).
      const subs = this.config.subscriptions[decision.holder];
      if (!subs) {
        decision.outcome = 'skipped';
        decision.outcomeNote = 'guild has no subscriptions';
        decision.appliedAt = stamp;
        continue;
      }
      const allSubs: Subscription[] = [];
      if (subs.active) allSubs.push(subs.active);
      allSubs.push(...subs.paused);
      const sub = allSubs.find(s => s.id === decision.subscriptionId);
      if (!sub) {
        decision.outcome = 'skipped';
        decision.outcomeNote = 'subscription no longer present';
        decision.appliedAt = stamp;
        continue;
      }
      if (sub.providerSubId !== decision.providerSubId) {
        decision.outcome = 'skipped';
        decision.outcomeNote = 'providerSubId changed since scheduling';
        decision.appliedAt = stamp;
        continue;
      }
      if (sub.variantId !== migration.sourceVariantId) {
        decision.outcome = 'skipped';
        decision.outcomeNote = 'variant changed since scheduling';
        decision.appliedAt = stamp;
        continue;
      }

      if (decision.decision === 'pending' && !decision.notifiedAt) {
        decision.outcome = 'skipped';
        decision.outcomeNote = 'the migration request never reached the owner, so no silent decision was applied';
        decision.appliedAt = stamp;
        continue;
      }

      const wasSilent = decision.decision === 'pending' || decision.decision === 'silent-applied';
      const effective = wasSilent
        ? (policy === 'continue' ? 'accepted' : 'declined')
        : decision.decision;
      const asked = decision.decision;
      if (wasSilent) decision.decision = 'silent-applied';

      try {
        const targetNow = this.config.tiers[migration.targetTierId];
        if (effective === 'accepted' && !targetNow) {
          decision.outcome = 'failed';
          decision.outcomeNote = 'the target tier no longer exists';
        } else if (effective === 'accepted' && tierKind(targetNow) !== this.kindOf(decision.holder)) {
          decision.outcome = 'failed';
          decision.outcomeNote = `the target tier is now a ${kindWord(tierKind(targetNow))} tier`;
        } else if (effective === 'accepted') {
          const state = await provider.migrateSubscriptionPrice(sub.providerSubId, migration.targetVariantId, 'none');
          // Update local cache to match the new variant. Provider webhooks
          // may also fire and we'll reconcile on top.
          const current = this.subscriptionById(decision.holder, sub.id);
          if (current && state) this.copyProviderState(decision.holder, current, state);
          if (current) {
            current.tierId = migration.targetTierId;
            current.offeringId = migration.targetOfferingId;
            current.variantId = migration.targetVariantId;
            current.updatedAt = stamp;
          }
          decision.outcome = 'migrated';
        } else {
          // declined OR silent + 'cancel' policy
          const state = provider.cancelSubscription && provider.capabilities.supportsCancel
            ? await provider.cancelSubscription(sub.providerSubId, false)
            : undefined;
          const current = this.subscriptionById(decision.holder, sub.id);
          if (current && state) this.copyProviderState(decision.holder, current, state);
          if (current) {
            current.autoRenew = false;
            current.updatedAt = stamp;
          }
          decision.outcome = 'cancelled';
        }
      } catch (err: any) {
        if (err instanceof MaintenanceRefusal) {
          decision.decision = asked;
          decided = decidedEarlier;
          stopForOrder();
          return;
        }
        decision.outcome = 'failed';
        decision.outcomeNote = err?.message || String(err);
      }
      decision.appliedAt = stamp;
      if (decision.outcome === 'failed') {
        console.error(`[PremiumManager] The price change ${migration.id} was not applied for ${holderWords(decision.holder)}: ${decision.outcomeNote}`);
      }

      // Per-decision notification.
      if (wasSilent && (decision.outcome === 'migrated' || decision.outcome === 'cancelled')) {
        void this.notify(decision.holder, 'migration.silence-applied', {
          tierName: targetTier?.displayName || migration.targetTierId,
          details: policy === 'continue' ? 'Migrated to the new plan automatically.' : 'Set to cancel at period end.',
        }, { carry });
      } else if (!wasSilent && decision.outcome === 'migrated') {
        void this.notify(decision.holder, 'migration.applied', {
          tierName: targetTier?.displayName || migration.targetTierId,
          providerName: this.providerDisplayName(migration.providerId),
        }, { carry });
      }
    }
    if (this.cannotWrite()) {
      forgetItems(carry.items.splice(0));
      return;
    }

    migration.status = 'applied';
    migration.appliedAt = stamp;
    this.writeAudit({
      timestamp: stamp,
      actor: 'system',
      action: 'migration.applied',
      providerId: migration.providerId,
      migrationId: migration.id,
      tierId: migration.targetTierId,
      offeringId: migration.targetOfferingId,
      metadata: {
        outcomes: migration.decisions.reduce((acc: Record<string, number>, d) => {
          const key = d.outcome || 'unknown';
          acc[key] = (acc[key] || 0) + 1;
          return acc;
        }, {}),
      },
    }, { carry });
    this.save({ carry });
    // Reference targetOffering only to prove it parsed at scheduling - the
    // scheduler doesn't actually need the offering object once the variant
    // change is applied. Touched here so future code can hook in.
    void targetOffering;
  }

  // ============================================================================
  // FULL CONFIG (admin)
  // ============================================================================

  getFullConfig(): PremiumConfig {
    this.ensureLoaded();
    return JSON.parse(JSON.stringify(this.config));
  }

  setFullConfig(config: PremiumConfig): boolean {
    if (this.refusedAtEntry()) return false;
    if (!config.tiers || typeof config.tiers !== 'object') return false;
    for (const [id, t] of Object.entries(config.tiers)) {
      if (!t.overrides) t.overrides = {};
      if (!t.offerings) t.offerings = [];
      if (id === 'free') {
        t.priority = 0;
        t.offerings = [];
      }
    }
    if (!config.tiers.free) {
      config.tiers.free = { displayName: 'Free', priority: 0, overrides: {}, offerings: [] };
    }
    const leftOut: LeftOut = { records: 0, noBuyer: 0, links: 0, decisions: 0 };
    const { eventsApplied: _given, ...kept } = normalizeConfig(config, leftOut);
    this.config = { ...kept, ...(this.config.eventsApplied ? { eventsApplied: this.config.eventsApplied } : {}) };
    if (leftOutTotal(leftOut) > 0) {
      console.error(`[PremiumManager] The configuration given to setFullConfig holds entries this version does not read: ${leftOutCounts(leftOut)}. They are left out of what is saved.`);
    }
    return this.save() !== null;
  }
}

/** Get the singleton PremiumManager instance. */
export function getPremiumManager(): PremiumManager {
  if (!instance) {
    instance = new PremiumManager();
    instance.load();
  }
  return instance;
}

/**
 * Starts the expiry checker and the payment providers' ticks once the bot has its Discord client (decision 23 of NB10),
 * and the replay of kept provider events that waits for it. Only the bot process outside maintenance owns them.
 */
export function startPremiumTickers(): void {
  if (!isBotProcess() || isMaintenanceBoot()) return;
  tickersStarted = true;
  const manager = getPremiumManager();
  manager.startExpiryChecker();
  getPaymentRegistry().startTickers();
  manager.startReplayIfReady();
}

/** The bot holds provider events it has not applied yet, or applies them now: the ticks skip. */
export function isPremiumReplaying(): boolean {
  return instance?.cacheState() === 'replaying';
}

/** Waits for the installs an op's events started under its ledger; nothing to wait for before PremiumManager exists. */
export function settlePremiumInstalls(ledger: WriteLedger): Promise<void> {
  return instance ? instance.settled(ledger) : Promise.resolve();
}

/** Drops this process's premium cache, when one exists (the local chain, after an op that was not ok). */
export function invalidatePremiumCache(): void {
  instance?.invalidate();
}

// What this process knew of premium-tiers.json may be stale after another holder of the writer lock.
onWriterTake(invalidatePremiumCache);

/** Reset the singleton (for tests). */
export function resetPremiumManager(): void {
  if (instance) instance.dispose();
  instance = null;
  tickersStarted = false;
  // A new manager stands for a new bot process: it journals under its own writer id.
  writerId = crypto.randomUUID();
  journalSeq = 0;
}
