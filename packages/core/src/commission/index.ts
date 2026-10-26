/**
 * 佣金模块公共出口。
 *
 * 用法：
 * ```ts
 * import { CommissionEngine, ReferralService, InMemoryCommissionStorage } from '@stripe-billing-kit/core';
 *
 * const storage = new InMemoryCommissionStorage(); // 生产环境换成 Prisma/pg 实现
 * const engine = new CommissionEngine({ config: { programId: 'default', storage } });
 * const referrals = new ReferralService({ storage });
 * ```
 */

// 类型
export type {
  ComponentType,
  ValueMode,
  DriverVariable,
  LadderStep,
  RewardComponent,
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
  ClawbackResult,
  ReviewTrigger,
  QueueStatus,
  AuditQueueItemRow,
  ConfigVersionRow,
  ReferralStatsRow,
  PayoutProviderName,
  PayoutStatus,
  PayoutRow,
  ProviderTransaction,
  PayoutProvider,
  CommissionJobType,
  CommissionJobStatus,
  CommissionJobRow,
} from './types.js';

// 存储
export { InMemoryCommissionStorage } from './storage-memory.js';
export { pgCommissionStorage, withTablePrefix, type PgCommissionStorageOptions } from './storage-pg.js';
export { prismaCommissionStorage, type PrismaCommissionLike } from './storage-prisma.js';

// 邀请关系
export {
  ReferralService,
  generateCode,
  type ReferralServiceOptions,
  type ValidateCodeResult,
  type BindResult,
} from './referrals.js';

// 推荐链
export { buildReferralChain, type ChainNode, type BuildChainResult } from './chain.js';

// 计算引擎
export {
  CommissionEngine,
  calculateStripeFee,
  matchRule,
  type CommissionEngineOptions,
} from './engine.js';

// webhook 事件接入
export {
  handleCommissionEvent,
  processCheckoutCompleted,
  processInvoicePaid,
  processChargeRefunded,
  processDisputeCreated,
  resolveTriggerScope,
  COMMISSION_EVENT_TYPES,
} from './events.js';

// REST 端点路由（主管线自动挂载；自定义适配器也可直接调用）
export { handleCommissionRequest } from './http.js';

// 风控审核（Level 1 自动化规则纯函数）
export {
  evaluateAutoReview,
  type AutoReviewRules,
  type AutoReviewInput,
  type AutoReviewResult,
} from './audit.js';

// 反作弊风险评分（7.2：综合风险画像纯函数）
export {
  calculateRiskScore,
  collectRiskFactors,
  DEFAULT_FRAUD_THRESHOLDS,
  type FraudDetectionMetrics,
  type FraudScoreThresholds,
  type RiskAssessment,
  type RiskLevel,
  type RiskAction,
} from './fraud.js';

// Level 3 周期性审计（7.1：高风险扫描 / 可疑佣金处置 / 欺诈报告）
export {
  runPeriodicAudit,
  type PeriodicAuditOptions,
  type HighRiskReferrer,
  type FraudReport,
} from './periodic-audit.js';

// 实时事件总线（6.3 SSE；适配层 SSE 端点订阅）
export {
  InMemoryReferralEventBus,
  type ReferralEventBus,
  type ReferralStreamEvent,
  type ReferralEventListener,
} from './stream-events.js';

// 打款腿（Phase 2：PayoutProvider 通道适配 + 结算服务）
export {
  PayoutService,
  ManualPayoutProvider,
  type PayoutServiceOptions,
  type CreatePayoutInput,
  type CreatePayoutResult,
} from './payouts.js';

// 真实打款通道（Phase 3：Stripe Connect 转账 + PayPal Payouts）
export {
  StripeConnectProvider,
  type StripeConnectProviderOptions,
} from './provider-stripe-connect.js';
export {
  PayPalProvider,
  mapPayPalStatus,
  type PayPalProviderOptions,
  type PayPalWebhookRequest,
} from './provider-paypal.js';

// 打款调度器（Phase 3：提现门槛/冻结期/批量结算，产品侧 cron 周期调用）
export {
  runScheduledPayouts,
  type ScheduledPayoutOptions,
  type ScheduledPayoutResult,
  type ScheduledPayoutSkip,
  type ScheduledSkipReason,
} from './payout-scheduler.js';

// 打款双向对账 + 月度财务报表（Phase 3：内部账本 vs 通道流水）
export {
  reconcilePayouts,
  generateMonthlyPayoutReport,
  type PayoutReconcileOptions,
  type PayoutReconcileReport,
  type PayoutMismatch,
  type PayoutMismatchKind,
  type MonthlyReportOptions,
  type MonthlyPayoutReport,
} from './payout-reconcile.js';

// Wizard 智能辅助（8.3：示例配方库 / 盈亏预估 / Linter 式配置校验）
export {
  EXAMPLE_RECIPES,
  estimateProfitability,
  lintCommissionConfig,
  type Recipe,
  type RecipeRule,
  type ProfitEstimateOptions,
  type ProfitEstimate,
  type ProfitHealth,
  type LintLevel,
  type ConfigLintIssue,
  type ConfigLintOptions,
  type ConfigLintReport,
} from './config-linter.js';

// Outbox 异步任务（5.4.2 webhook 快速响应）
export {
  enqueueCommissionJob,
  processCommissionJobs,
  type CommissionJobHandlers,
  type EnqueueCommissionJobInput,
  type ProcessJobsOptions,
  type ProcessJobsResult,
} from './jobs.js';
