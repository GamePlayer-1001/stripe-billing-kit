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

export { BillingProvider, BillingApiError, useBillingBasePath } from './client.js';
export type { BillingClientConfig } from './client.js';

export {
  usePlans,
  useCheckout,
  useCheckoutSync,
  useBillingStatus,
  usePortal,
  useReferrals,
  useReferralEvents,
} from './hooks.js';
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
} from './hooks.js';

export { PricingSection, SubscriptionGate, BillingPortalButton } from './components.js';
export { formatMoney, toMinorUnits } from './format.js';
export type {
  PricingSectionProps,
  PricingSectionRenderProps,
  PricingLabels,
  SubscriptionGateProps,
  BillingPortalButtonProps,
} from './components.js';
