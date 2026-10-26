import type Stripe from 'stripe';
import type { BillingContext, PlanDef, SupportedCurrency } from './config.js';
import { DEFAULT_MAX_VARIABLE_AMOUNT, DEFAULT_MIN_VARIABLE_AMOUNT, SUPPORTED_CURRENCIES } from './config.js';
import { BillingError, wrapStripeError } from './errors.js';
import { featuresOf, pricePlanOf } from './plans.js';

export interface CatalogPrice {
  currency: string;
  /** 最小货币单位(如美分 / 分);custom/metered/credit_variable 价格为 null */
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
  type: PlanDef['type'];
  features: string[];
  product: CatalogProduct;
  price: CatalogPrice;
  /** 试用天数(试用类套餐) */
  trialDays: number | null;
  /** 额度包点数(credit_package) */
  creditAmount: number | null;
  /** 可变金额充值的币种与金额范围(credit_variable,最小货币单位) */
  variable: { currency: SupportedCurrency; min: number; max: number } | null;
}

export interface Catalog {
  plans: CatalogPlan[];
  updatedAt: string;
}

interface CacheEntry {
  catalog: Catalog;
  expiresAt: number;
}

/** Stripe 单次 prices.list 最多接受 10 个 lookup_keys */
const LOOKUP_KEYS_PER_REQUEST = 10;
/** 回源失败时继续提供旧目录的重试间隔 */
const STALE_RETRY_MS = 30_000;
/** 目录解析出 0 个套餐(多半是瞬时故障/配置错误)时的短缓存 */
const EMPTY_CATALOG_TTL_MS = 15_000;

const cache = new WeakMap<BillingContext, CacheEntry>();
const inflight = new WeakMap<BillingContext, Promise<Catalog>>();
const generation = new WeakMap<BillingContext, number>();

/** webhook 收到 price.created/updated 或 product.updated 时调用,强制下一次请求回源 Stripe */
export function invalidateCatalogCache(ctx: BillingContext): void {
  cache.delete(ctx);
  // 作废进行中的回源:它在失效之前发起,结果可能是旧价格
  generation.set(ctx, (generation.get(ctx) ?? 0) + 1);
  inflight.delete(ctx);
  ctx.logger.info('billing.catalog.cache_invalidated');
}

function toCatalogPlan(plan: PlanDef, price: Stripe.Price | null, product: Stripe.Product): CatalogPlan {
  const variableCurrency: SupportedCurrency = plan.variableCurrency ?? 'usd';
  return {
    key: plan.key,
    type: plan.type,
    features: featuresOf(plan),
    product: {
      name: product.name,
      description: product.description,
      marketingFeatures: (product.marketing_features ?? [])
        .map((f) => f.name)
        .filter((n): n is string => Boolean(n)),
      images: product.images ?? [],
    },
    price: price
      ? {
          currency: price.currency,
          unitAmount: price.unit_amount,
          interval: price.recurring?.interval ?? null,
          intervalCount: price.recurring?.interval_count ?? null,
          trialPeriodDays: plan.trialDays ?? price.recurring?.trial_period_days ?? null,
        }
      : { currency: variableCurrency, unitAmount: null, interval: null, intervalCount: null, trialPeriodDays: null },
    trialDays: plan.trialDays ?? null,
    creditAmount: plan.creditAmount ?? null,
    variable:
      plan.type === 'credit_variable'
        ? {
            currency: variableCurrency,
            min: plan.variableMinAmount ?? DEFAULT_MIN_VARIABLE_AMOUNT,
            max: plan.variableMaxAmount ?? DEFAULT_MAX_VARIABLE_AMOUNT,
          }
        : null,
  };
}

async function fetchCatalog(ctx: BillingContext): Promise<Catalog> {
  // 计费价格归属:试用套餐取转正套餐的价格;credit_variable 没有固定价格
  const priced = ctx.config.plans
    .filter((p) => p.type !== 'credit_variable')
    .map((p) => ({ plan: p, ref: pricePlanOf(ctx, p).ref }));

  const lookupKeys = [...new Set(priced.map((x) => x.ref?.lookupKey).filter((k): k is string => Boolean(k)))];
  const priceIds = [...new Set(priced.map((x) => x.ref?.priceId).filter((k): k is string => Boolean(k)))];

  const priceByLookup = new Map<string, Stripe.Price>();
  const priceById = new Map<string, Stripe.Price>();

  const chunks: string[][] = [];
  for (let i = 0; i < lookupKeys.length; i += LOOKUP_KEYS_PER_REQUEST) {
    chunks.push(lookupKeys.slice(i, i + LOOKUP_KEYS_PER_REQUEST));
  }
  await Promise.all([
    ...chunks.map(async (chunk) => {
      const res = await ctx.stripe.prices.list({ lookup_keys: chunk, active: true, limit: 100, expand: ['data.product'] });
      for (const price of res.data) if (price.lookup_key) priceByLookup.set(price.lookup_key, price);
    }),
    ...priceIds.map(async (priceId) => {
      try {
        const price = await ctx.stripe.prices.retrieve(priceId, { expand: ['product'] });
        if (price.active) priceById.set(priceId, price);
      } catch (err) {
        ctx.logger.warn('billing.catalog.price_retrieve_failed', { priceId, err: String(err) });
      }
    }),
  ]);

  const productById = new Map<string, Stripe.Product>();
  const variableProducts = [
    ...new Set(
      ctx.config.plans.filter((p) => p.type === 'credit_variable' && p.variableProductId).map((p) => p.variableProductId!),
    ),
  ];
  await Promise.all(
    variableProducts.map(async (id) => {
      try {
        const product = await ctx.stripe.products.retrieve(id);
        if (!product.deleted && product.active) productById.set(id, product);
      } catch (err) {
        ctx.logger.warn('billing.catalog.product_retrieve_failed', { productId: id, err: String(err) });
      }
    }),
  );

  const plans: CatalogPlan[] = [];
  for (const plan of ctx.config.plans) {
    if (plan.type === 'credit_variable') {
      const product = plan.variableProductId ? productById.get(plan.variableProductId) : undefined;
      if (!product) {
        ctx.logger.warn('billing.catalog.plan_missing_product', { planKey: plan.key });
        continue;
      }
      plans.push(toCatalogPlan(plan, null, product));
      continue;
    }

    const ref = pricePlanOf(ctx, plan).ref;
    const price = ref?.lookupKey ? priceByLookup.get(ref.lookupKey) : ref?.priceId ? priceById.get(ref.priceId) : undefined;
    if (!price) {
      // 拿不到有效价格(lookup_key 拼错 / price 归档 / 用错 account)→ 跳过并告警,不让整个目录挂掉
      ctx.logger.warn('billing.catalog.plan_missing_price', { planKey: plan.key, ref });
      continue;
    }
    const product = price.product;
    if (!product || typeof product === 'string' || product.deleted) {
      ctx.logger.warn('billing.catalog.plan_missing_product', { planKey: plan.key });
      continue;
    }
    if (!SUPPORTED_CURRENCIES.includes(price.currency as SupportedCurrency)) {
      ctx.logger.warn('billing.catalog.unsupported_currency', { planKey: plan.key, currency: price.currency });
    }
    plans.push(toCatalogPlan(plan, price, product));
  }

  return { plans, updatedAt: new Date().toISOString() };
}

export async function getCatalog(ctx: BillingContext): Promise<Catalog> {
  const entry = cache.get(ctx);
  if (entry && entry.expiresAt > Date.now()) return entry.catalog;

  const existing = inflight.get(ctx);
  if (existing) return existing; // single-flight:过期瞬间的并发请求共用一次回源

  const gen = generation.get(ctx) ?? 0;
  const promise = fetchCatalog(ctx)
    .then((catalog) => {
      if ((generation.get(ctx) ?? 0) === gen) {
        const ttlMs =
          catalog.plans.length === 0 && ctx.config.plans.length > 0
            ? EMPTY_CATALOG_TTL_MS
            : (ctx.config.catalogTtlSeconds ?? 600) * 1000;
        cache.set(ctx, { catalog, expiresAt: Date.now() + ttlMs });
      }
      return catalog;
    })
    .catch((err) => {
      // 回源失败但有过期缓存 → 降级返回旧数据(短间隔后重试,而不是再缓存一整个 TTL)
      if (entry) {
        ctx.logger.error('billing.catalog.refresh_failed_stale_served', { err: String(err) });
        cache.set(ctx, { catalog: entry.catalog, expiresAt: Date.now() + STALE_RETRY_MS });
        return entry.catalog;
      }
      throw wrapStripeError(err, '拉取 Stripe 商品目录失败');
    })
    .finally(() => {
      if (inflight.get(ctx) === promise) inflight.delete(ctx);
    });
  inflight.set(ctx, promise);
  return promise;
}

/**
 * 解析 plan → Stripe Price(checkout 前使用;直接从 Stripe 获取最新,不走目录缓存)。
 * 试用套餐取转正套餐的价格。
 */
export async function resolvePrice(ctx: BillingContext, planKey: string): Promise<Stripe.Price> {
  const plan = ctx.plansByKey.get(planKey);
  if (!plan) throw new BillingError('invalid_plan', `未知 planKey:${planKey}`);
  if (plan.type === 'credit_variable') {
    throw new BillingError('invalid_plan', `planKey ${planKey} 是 credit_variable,没有固定价格`);
  }
  const ref = pricePlanOf(ctx, plan).ref;
  if (!ref?.priceId && !ref?.lookupKey) {
    throw new BillingError('invalid_plan', `planKey ${planKey} 缺少 priceId 或 lookupKey`);
  }

  let price: Stripe.Price | undefined;
  try {
    price = ref.priceId
      ? await ctx.stripe.prices.retrieve(ref.priceId)
      : (await ctx.stripe.prices.list({ lookup_keys: [ref.lookupKey!], active: true, limit: 1 })).data[0];
  } catch (err) {
    throw wrapStripeError(err, `查询 planKey ${planKey} 的价格失败`);
  }
  if (!price || !price.active) {
    throw new BillingError('invalid_plan', `planKey ${planKey} 在 Stripe 无有效价格(lookup_key/price 不存在或已归档)`);
  }
  return price;
}

/** 解析 plan → 实际 price id。priceId 直填的引用不额外打 Stripe API。 */
export async function resolvePriceId(ctx: BillingContext, planKey: string): Promise<string> {
  const plan = ctx.plansByKey.get(planKey);
  if (!plan) throw new BillingError('invalid_plan', `未知 planKey:${planKey}`);
  const ref = pricePlanOf(ctx, plan).ref;
  if (ref?.priceId) return ref.priceId;
  return (await resolvePrice(ctx, planKey)).id;
}
