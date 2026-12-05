'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import { currentPosition } from '@/lib/geo';
import { useLoad, useRealtime } from '@/lib/hooks';
import { supabase } from '@/lib/supabase';
import type { Booking } from '@/lib/types';

const SHARE_MS = 10_000;

/**
 * While a partner is on the way, shares the customer's live position with them, so both can
 * find each other at pickup. Uses real GPS only (the browser asks permission); without it the
 * partner still has the job address.
 */
export function CustomerLocationSharer({ userId }: { userId: string }) {
  const { data, reload } = useLoad(async () => {
    const { data: bookings } = await supabase.from('bookings').select('id, status').eq('customer_id', userId).eq('status', 'on_the_way');
    return (bookings ?? []) as Pick<Booking, 'id' | 'status'>[];
  }, [userId]);
  useRealtime('bookings', `customer_id=eq.${userId}`, reload);

  const ids = useRef<string[]>([]);
  useLayoutEffect(() => {
    ids.current = (data ?? []).map((b) => b.id);
  });
  const active = !!data?.length;

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const tick = async () => {
      const p = await currentPosition(6000);
      if (!p || stopped || !ids.current.length) return;
      await supabase.from('customer_locations').insert(ids.current.map((id) => ({ booking_id: id, customer_id: userId, lat: p.lat, lng: p.lng })));
    };
    tick();
    const t = setInterval(tick, SHARE_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [active, userId]);

  return null;
}
