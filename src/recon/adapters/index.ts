import { adyenAdapter } from './adyen.ts';
import { stripeAdapter } from './stripe.ts';
import type { Psp, SettlementAdapter } from './types.ts';

export const adapters: Record<Psp, SettlementAdapter> = { stripe: stripeAdapter, adyen: adyenAdapter };

export function getAdapter(psp: string): SettlementAdapter {
  const a = adapters[psp as Psp];
  if (!a) throw new Error(`unknown PSP "${psp}" (expected one of: ${Object.keys(adapters).join(', ')})`);
  return a;
}

export type { Psp, SettlementAdapter, SettlementRow } from './types.ts';
