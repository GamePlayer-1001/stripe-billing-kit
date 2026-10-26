/**
 * HTTP 契约响应类型(与 @billing-kit/core 的 Catalog/BillingStatus 结构一致)。
 * 刻意不 import core:React 包只消费 HTTP 契约,保持前端零服务端依赖。
 * (本文件为 React 包 types.ts 的同步副本,保持 Vue 包零服务端依赖。)
 */

export type PlanType =
  | 'subscription'
  | 'one_time'
  | 'trial_then_subscribe'
  | 'trial_no_convert'
  | 'metered'
  | 'credit_package'
  | 'credit_variable'
  | 'daily'
  | 'first_trial';

export interface CatalogPrice {
  /** 小写 ISO 币种(usd / cny) */
  currency: string;
  /** 最小货币单位(美分 / 分);custom/metered/credit_variable 为 null */
  unitAmount: number | null;
  interval: 'day' | 'week' | 'month' | 'year' | null;
  intervalCount: number | null;
  trialPeriodDays: number | null;
}

export interface CatalogProduct {
  name: string;
  description: string | null;
  marketingFeatures: string[];
  images: string[];
}

export interface CatalogPlan {
  key: string;
  type: PlanType;
  features: string[];
  product: CatalogProduct;
  price: CatalogPrice;
  trialDays: number | null;
  creditAmount: number | null;
  /** credit_variable:币种与可充值金额范围(最小货币单位) */
  variable: { currency: 'usd' | 'cny'; min: number; max: number } | null;
}

export interface Catalog {
  plans: CatalogPlan[];
  updatedAt: string;
}

export interface Entitlement {
  planKey: string;
  features: string[];
  source: 'subscription' | 'purchase';
  status: 'active' | 'trialing' | 'past_due' | 'canceled' | 'none';
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  creditsRemaining?: number;
}

export interface BillingStatus {
  entitlements: Entitlement[];
  hasAccess: Record<string, boolean>;
  /** 当前用户不可再购买的套餐 key(已用过的一次性试用等),定价页据此隐藏 */
  unavailablePlans: string[];
}

// ── 邀请返利(佣金模块 REST 契约,见 COMMISSION-SYSTEM-SPEC 6.0/6.2) ──

/** GET /referrals/:userId/stats 响应 */
export interface ReferralStats {
  totalInvites: number;
  convertedCount: number;
  activeRelationships: number;
  /** 转化率(%,1 位小数) */
  conversionRate: number;
  /** 佣金总额(最小货币单位) */
  totalEarnings: number;
  /** 待结算(最小货币单位) */
  pendingCommissions: number;
  /** 本月已到账打款(最小货币单位) */
  paidThisMonth: number;
}

/** POST /referrals/generate 响应 */
export interface ReferralInvite {
  code: string;
  link: string | null;
  isActive: boolean;
  totalInvites: number;
  convertedCount: number;
}

/** GET /referrals/:userId/commissions 明细项(推荐人视角,不含内部演算字段) */
export interface ReferralCommission {
  id: string;
  planKey: string;
  /** 现金佣金(最小货币单位) */
  amount: number;
  currency: string;
  tierLevel: number;
  status: 'PENDING' | 'APPROVED' | 'PAID' | 'REFUNDED' | 'REJECTED' | 'EXPIRED';
  createdAt: string;
  /** 冻结期截止时间 */
  validUntil?: string;
  /** 仅管理员视角返回 */
  orderId?: string;
}

/** SSE 推送事件(6.3.2);stats.refreshed 为轮询降级时的合成事件 */
export type ReferralClientEvent =
  | { type: 'commission.created'; data: { commissionId: string; amount: number; currency: string; tierLevel: number } }
  | { type: 'commission.approved'; data: { commissionId: string; amount: number } }
  | { type: 'commission.paid'; data: { commissionId: string; amount: number } }
  | { type: 'referral.registered'; data: { maskedEmail: string | null } }
  | { type: 'stats.refreshed'; data: ReferralStats };
