'use client';

import { useSettings } from './hooks';

/**
 * Kamvale's percentage fees, from admin settings: the customer pays a service fee on top of the
 * labour, and the partner pays a commission out of it. Matches customer_fee() / worker_commission().
 */
export function useFees() {
  const s = useSettings();
  const feePct = Number(s?.customer_fee_percent ?? 10);
  const commissionPct = Number(s?.worker_commission_percent ?? 5);
  const commission = (amount: number) => Math.ceil((Math.max(amount, 0) * commissionPct) / 100);
  return {
    feePct,
    commissionPct,
    commission,
    /** What the partner takes home from a labour amount. */
    net: (amount: number) => amount - commission(amount),
  };
}
