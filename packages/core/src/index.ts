import type { BillingConfig } from './config.js';
import { createBillingContext } from './config.js';
import { getCatalog as getCatalogCtx, invalidateCatalogCache as invalidateCtx, resolvePriceId as resolvePriceIdCtx, type Catalog } from './catalog.js';
import { createCheckoutSession as createCheckoutCtx, type CreateCheckoutInput, type CreateCheckoutResult } from './checkout.js';
import { createPortalSession as createPortalCtx } from './portal.js';
import {
  syncStripeToDb as syncCtx,
  syncCheckoutSession as syncSessionCtx,
  type SyncCheckoutSessionOptions,
} from './sync.js';
import {
  getEntitlements as getEntCtx,
  hasAccess as hasAccessCtx,
  getCreditBalance as getCreditBalanceCtx,
  consumeUserCredit as consumeUserCreditCtx,
  isDailyPassActive as isDailyPassActiveCtx,
  hasSubscribedPlan as hasSubscribedPlanCtx,
  hasUsedFirstTrial as hasUsedFirstTrialCtx,
  subscriptionGrantsAccess as subscriptionGrantsAccessCtx,
  type BillingStatus,
} from './entitlements.js';
import {
  reportUsage as reportUsageCtx,
  getMeterUsage as getMeterUsageCtx,
  type ReportUsageInput,
  type ReportUsageResult,
  type GetMeterUsageInput,
  type GetMeterUsageResult,
} from './metered.js';
import type { SubscriptionRow } from './storage/types.js';
import { handleWebhookRequest as handleWebhookCtx, type WebhookResult } from './webhook.js';
import { reconcile as reconcileCtx, type ReconcileOptions, type ReconcileReport } from './reconcile.js';

/**
 * 公开 API 统一接受 BillingConfig(createBillingContext 内部有 WeakMap 缓存,
 * 同一 config 对象共享同一 Stripe client 与 catalog 缓存,重复调用零开销)。
 */

export async function getCatalog(config: BillingConfig): Promise<Catalog> {
  return getCatalogCtx(createBillingContext(config));
}

export function invalidateCatalogCache(config: BillingConfig): void {
  invalidateCtx(createBillingContext(config));
}

export async function resolvePriceId(config: BillingConfig, planKey: string): Promise<string> {
  return resolvePriceIdCtx(createBillingContext(config), planKey);
}

export async function createCheckoutSession(
  config: BillingConfig,
  input: CreateCheckoutInput,
): Promise<CreateCheckoutResult> {
  return createCheckoutCtx(createBillingContext(config), input);
}

export async function createPortalSession(config: BillingConfig, userId: string): Promise<{ url: string }> {
  return createPortalCtx(createBillingContext(config), userId);
}

export async function syncStripeToDb(config: BillingConfig, stripeCustomerId: string): Promise<void> {
  return syncCtx(createBillingContext(config), stripeCustomerId);
}

/**
 * 成功回跳页兜底同步。传入 options.userId(当前登录用户)会校验该会话属于此用户。
 * 返回 recorded=本次是否新补录了一次性购买。
 */
export async function syncCheckoutSession(
  config: BillingConfig,
  sessionId: string,
  options?: SyncCheckoutSessionOptions,
): Promise<{ recorded: boolean }> {
  return syncSessionCtx(createBillingContext(config), sessionId, options);
}

export async function getEntitlements(config: BillingConfig, userId: string): Promise<BillingStatus> {
  return getEntCtx(createBillingContext(config), userId);
}

export async function hasAccess(config: BillingConfig, userId: string, feature: string): Promise<boolean> {
  return hasAccessCtx(createBillingContext(config), userId, feature);
}

export async function handleWebhookRequest(
  config: BillingConfig,
  rawBody: string | Buffer,
  signature: string | null,
): Promise<WebhookResult> {
  return handleWebhookCtx(createBillingContext(config), rawBody, signature);
}

// ── 配置与上下文 ──
export type {
  BillingConfig,
  BillingContext,
  BillingHooks,
  BillingLogger,
  PlanDef,
  PlanRef,
  PlanType,
  SupportedCurrency,
  CheckoutCompletedContext,
  CheckoutFailedContext,
  CheckoutParamsContext,
  CheckoutSessionParams,
  SubscriptionChangedContext,
  PaymentFailedContext,
} from './config.js';
export {
  createBillingContext,
  SUPPORTED_CURRENCIES,
  DEFAULT_MIN_VARIABLE_AMOUNT,
  DEFAULT_MAX_VARIABLE_AMOUNT,
  DEFAULT_MAX_QUANTITY,
  PLAN_TYPES,
  KIT_VERSION,
} from './config.js';

// ── 密钥权限自检(Restricted Key 联调用)──
export { checkStripePermissions } from './diagnostics.js';
export type { PermissionCheck, PermissionReport } from './diagnostics.js';

// ── 类型 ──
export type { Catalog, CatalogPlan, CatalogPrice, CatalogProduct } from './catalog.js';
export type { CreateCheckoutInput, CreateCheckoutResult } from './checkout.js';
export type { Entitlement, BillingStatus } from './entitlements.js';
export type { WebhookResult } from './webhook.js';

// ── HTTP 契约(适配器用)──
export type { BillingHttpRequest, BillingHttpResponse } from './http.js';
export { handleBillingRequest, needsRawBody, isPublicRoute, RAW_BODY_PATHS } from './http.js';

// ── 存储 ──
export type { StorageAdapter, CustomerRow, SubscriptionRow, PurchaseRow, PurchaseStatus } from './storage/types.js';

// ── 错误 ──
export { BillingError, isBillingError, isStripeError, wrapStripeError } from './errors.js';

// ── 套餐解析(sync / 钩子 / 佣金共用的唯一口径)──
export { resolvePlanKey, subscriptionPlanKey, planMatchesPrice } from './plans.js';

// ── 按量计费（metered）──
export async function reportUsage(config: BillingConfig, input: ReportUsageInput): Promise<ReportUsageResult> {
  return reportUsageCtx(createBillingContext(config), input);
}

export async function getMeterUsage(config: BillingConfig, input: GetMeterUsageInput): Promise<GetMeterUsageResult> {
  return getMeterUsageCtx(createBillingContext(config), input);
}
export type { ReportUsageInput, ReportUsageResult, GetMeterUsageInput, GetMeterUsageResult } from './metered.js';

// ── 额度包 + 日付通行证 + 单次试用套餐（entitlements 扩展）──
export async function getCreditBalance(config: BillingConfig, userId: string): Promise<number> {
  return getCreditBalanceCtx(createBillingContext(config), userId);
}

/** 原子扣减额度,返回扣减后的余额;额度不足抛 BillingError('insufficient_credits') */
export async function consumeUserCredit(config: BillingConfig, userId: string, amount: number): Promise<number> {
  return consumeUserCreditCtx(createBillingContext(config), userId, amount);
}

export async function isDailyPassActive(config: BillingConfig, userId: string, planKey: string): Promise<boolean> {
  return isDailyPassActiveCtx(createBillingContext(config), userId, planKey);
}

export async function hasSubscribedPlan(config: BillingConfig, userId: string, planKey: string): Promise<boolean> {
  return hasSubscribedPlanCtx(createBillingContext(config), userId, planKey);
}

export async function hasUsedFirstTrial(config: BillingConfig, userId: string, planKey: string): Promise<boolean> {
  return hasUsedFirstTrialCtx(createBillingContext(config), userId, planKey);
}

/** 订阅行当前是否授予权益(与 getEntitlements 同一口径:宽限期 / past_due 策略) */
export function subscriptionGrantsAccess(
  config: BillingConfig,
  sub: Pick<SubscriptionRow, 'status' | 'currentPeriodEnd'>,
  now?: number,
): boolean {
  return subscriptionGrantsAccessCtx({ config }, sub, now);
}

// ── 对账兜底（cron 调用；如每天凌晨一次）──
export async function reconcile(config: BillingConfig, options?: ReconcileOptions): Promise<ReconcileReport> {
  return reconcileCtx(createBillingContext(config), options);
}
export type { ReconcileOptions, ReconcileReport } from './reconcile.js';

export type { BillingErrorCode } from './errors.js';

// ── 佣金 / 邀请返利模块（Phase 1 MVP）──
export {
  CommissionEngine,
  ReferralService,
  InMemoryCommissionStorage,
  pgCommissionStorage,
  prismaCommissionStorage,
  buildReferralChain,
  calculateStripeFee,
  matchRule,
  generateCode,
  handleCommissionEvent,
  processCheckoutCompleted,
  processInvoicePaid,
  processChargeRefunded,
  processDisputeCreated,
  resolveTriggerScope,
  COMMISSION_EVENT_TYPES,
  handleCommissionRequest,
  evaluateAutoReview,
  calculateRiskScore,
  collectRiskFactors,
  DEFAULT_FRAUD_THRESHOLDS,
  runPeriodicAudit,
  InMemoryReferralEventBus,
  PayoutService,
  ManualPayoutProvider,
  StripeConnectProvider,
  PayPalProvider,
  mapPayPalStatus,
  runScheduledPayouts,
  reconcilePayouts,
  generateMonthlyPayoutReport,
  EXAMPLE_RECIPES,
  estimateProfitability,
  lintCommissionConfig,
  enqueueCommissionJob,
  processCommissionJobs,
} from './commission/index.js';
export type {
  RewardComponent,
  ComponentType,
  ValueMode,
  DriverVariable,
  LadderStep,
  TriggerScope,
  CommissionBase,
  PlatformFeeHandlingMode,
  RelationshipStatus,
  CommissionStatus,
  ReviewStatus,
  GrantStatus,
  ReferralCodeRow,
  ReferralRelationshipRow,
  CommissionRuleRow,
  CommissionRow,
  RateBreakdownEntry,
  CommissionStorage,
  StripeFeeConfig,
  ProductRewardGrantInput,
  CommissionHooks,
  CommissionConfig,
  CalculateCommissionInput,
  TierCommissionResult,
  CommissionCalculationResult,
  CommissionEngineOptions,
  ReferralServiceOptions,
  ValidateCodeResult,
  BindResult,
  ChainNode,
  BuildChainResult,
  PrismaCommissionLike,
  ClawbackResult,
  ReviewTrigger,
  QueueStatus,
  AuditQueueItemRow,
  ConfigVersionRow,
  ReferralStatsRow,
  AutoReviewRules,
  AutoReviewInput,
  AutoReviewResult,
  FraudDetectionMetrics,
  FraudScoreThresholds,
  RiskAssessment,
  RiskLevel,
  RiskAction,
  PeriodicAuditOptions,
  HighRiskReferrer,
  FraudReport,
  StripeConnectProviderOptions,
  PayPalProviderOptions,
  ScheduledPayoutOptions,
  ScheduledPayoutResult,
  ScheduledPayoutSkip,
  ScheduledSkipReason,
  PayoutReconcileOptions,
  PayoutReconcileReport,
  PayoutMismatch,
  PayoutMismatchKind,
  MonthlyReportOptions,
  MonthlyPayoutReport,
  Recipe,
  RecipeRule,
  ProfitEstimateOptions,
  ProfitEstimate,
  ProfitHealth,
  LintLevel,
  ConfigLintIssue,
  ConfigLintOptions,
  ConfigLintReport,
  ReferralEventBus,
  ReferralStreamEvent,
  ReferralEventListener,
  PayoutProviderName,
  PayoutStatus,
  PayoutRow,
  ProviderTransaction,
  PayoutProvider,
  PayoutServiceOptions,
  CreatePayoutInput,
  CreatePayoutResult,
  CommissionJobType,
  CommissionJobStatus,
  CommissionJobRow,
  CommissionJobHandlers,
  EnqueueCommissionJobInput,
  ProcessJobsOptions,
  ProcessJobsResult,
} from './commission/index.js';
