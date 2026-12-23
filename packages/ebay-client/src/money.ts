import { CURRENCY_CODE_PATTERN, formatUnits } from '@formless63/exact-decimal';
import { z } from 'zod';

import { DECIMAL, absDecimal, divideExact, scaleOf, sumDecimals } from './decimal.ts';
import { attribute, type XmlElement } from '@formless63/provider-http/xml';

/** An amount exactly as eBay reported it: a decimal string, never a float, and its ISO 4217 currency. */
export interface EbayAmount {
  value: string;
  currency: string;
}

/**
 * A reported amount. `convertedFrom` is the amount before eBay converted it into `currency` (REST
 * `convertedFromValue`/`convertedFromCurrency`), or null when no conversion took place.
 */
export interface EbayMoney extends EbayAmount {
  convertedFrom: EbayAmount | null;
}

/** REST `Amount` / `ConvertedAmount`. A value that is not a decimal string fails the schema. */
export const amountSchema = z.object({
  value: z.string().regex(DECIMAL),
  currency: z.string().regex(CURRENCY_CODE_PATTERN),
  convertedFromValue: z.string().regex(DECIMAL).optional(),
  convertedFromCurrency: z.string().regex(CURRENCY_CODE_PATTERN).optional()
});

export type RawAmount = z.infer<typeof amountSchema>;

export function money(raw: RawAmount | undefined | null): EbayMoney | null {
  if (!raw) return null;
  const convertedFrom =
    raw.convertedFromValue !== undefined && raw.convertedFromCurrency !== undefined
      ? { value: raw.convertedFromValue, currency: raw.convertedFromCurrency }
      : null;
  return { value: raw.value, currency: raw.currency, convertedFrom };
}

/**
 * Trading `AmountType`: `<CurrentPrice currencyID="USD">12.50</CurrentPrice>`. Null when absent;
 * `undefined` when present but malformed, so a caller can refuse the row.
 */
export function xmlMoney(element: XmlElement | null): EbayMoney | null | undefined {
  if (!element) return null;
  const value = element.text.trim();
  const currency = attribute(element, 'currencyID');
  if (!DECIMAL.test(value) || currency === null || !CURRENCY_CODE_PATTERN.test(currency)) return undefined;
  return { value, currency, convertedFrom: null };
}

/**
 * Exact sum of amounts in one currency. Null when the list is empty or the currencies differ: amounts
 * in different currencies are never added.
 */
export function sumAmounts(amounts: readonly EbayAmount[], magnitudes = false): EbayAmount | null {
  const first = amounts[0];
  if (!first || amounts.some((amount) => amount.currency !== first.currency)) return null;
  const values = amounts.map((amount) => (magnitudes ? absDecimal(amount.value) : amount.value));
  return { value: sumDecimals(values, scaleOf(first.value)), currency: first.currency };
}

/** Exact `amount / quantity`, or null when it does not terminate. */
export function divideAmount(amount: EbayAmount, quantity: number): EbayAmount | null {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return null;
  const value = divideExact(amount.value, BigInt(quantity));
  return value === null ? null : { value, currency: amount.currency };
}

/** A zero in the given currency, at the scale of a sibling amount. */
export function zeroLike(amount: EbayAmount): EbayAmount {
  return { value: formatUnits(0n, scaleOf(amount.value)), currency: amount.currency };
}
