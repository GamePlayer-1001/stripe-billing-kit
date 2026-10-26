export type {
  PlanType,
  Catalog,
  CatalogPlan,
  CatalogPrice,
  CatalogProduct,
  Entitlement,
  BillingStatus,
  ReferralStats,
  ReferralInvite,
  ReferralCommission,
  ReferralClientEvent,
} from './types.js';

export { provideBillingConfig, useBillingConfig, BillingApiError } from './client.js';
export type { BillingClientConfig } from './client.js';

export {
  usePlans,
  useCheckout,
  useCheckoutSync,
  useBillingStatus,
  usePortal,
  useReferrals,
  useReferralEvents,
} from './composables.js';
export type {
  UsePlansResult,
  UseCheckoutResult,
  CheckoutExtra,
  CheckoutSyncState,
  UseBillingStatusResult,
  UsePortalResult,
  UseReferralsResult,
  UseReferralEventsOptions,
  ReferralEventsMode,
} from './composables.js';
