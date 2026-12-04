import { getActivePlansByProduct } from '../model/planModel.js';

export const getPlansService = async ({ productId, country, currency, product }) => {

  const rows = await getActivePlansByProduct( productId, country, currency );

  const plans = rows.map((plan) => {
    
    const amountMinor = plan.effective_price_minor == null ? null : Number(plan.effective_price_minor);

    const effectiveCurrency = plan.effective_currency;

    return {
      code: plan.code,
      name: plan.name,
      priceMinor: amountMinor,
      currency: effectiveCurrency,

      // Backward compatibility with existing clients.
      pricePaise:
        effectiveCurrency === 'INR' ? amountMinor : null,

      priceRupees:
        effectiveCurrency === 'INR' && amountMinor != null
          ? amountMinor / 100
          : null,

      durationDays: plan.duration_days,

      pricingSource:
        plan.country_price_minor != null
          ? 'country'
          : 'default',
    };
  });

  return {
    product: {
      code: product.code,
      name: product.name,
    },
    pricing: {
      country,
      currency: currency ?? 'INR',
    },
    plans,
  };
};
