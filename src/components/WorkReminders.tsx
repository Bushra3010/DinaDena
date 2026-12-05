'use client';

import { useEffect, useState } from 'react';
import { AlarmClock, UtensilsCrossed } from 'lucide-react';
import { timeOnly } from '@/lib/format';
import { useLoad, useRealtime, useSettings } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n';
import { startRinging } from '@/lib/ringtone';
import { rpc, supabase } from '@/lib/supabase';
import type { Booking, Job } from '@/lib/types';
import { Button, Modal } from './ui';

type Kind = 'lunch' | 'end';
type Due = { bookingId: string; kind: Kind; at: number; title: string };

const FULL_DAY = 480;

const dayKey = (d = new Date()) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
const storageKey = (bookingId: string, kind: Kind) => `kamvale.reminded.${bookingId}.${kind}.${dayKey()}`;
function alreadyShown(bookingId: string, kind: Kind) {
  try {
    return !!localStorage.getItem(storageKey(bookingId, kind));
  } catch {
    return false;
  }
}
function markShown(bookingId: string, kind: Kind) {
  try {
    localStorage.setItem(storageKey(bookingId, kind), '1');
  } catch {}
}

/**
 * A few minutes before lunch (full-day jobs) and before the work end time, rings and shows a
 * reminder to both the customer and the partner, and adds it to both notification lists.
 * Runs while the app is open; ringing a closed app needs push notifications.
 */
export function WorkReminders({ userId, role }: { userId: string; role: 'customer' | 'worker' }) {
  const { t } = useI18n();
  const settings = useSettings();
  const [shown, setShown] = useState<Due | null>(null);
  const column = role === 'customer' ? 'customer_id' : 'worker_id';

  const { data, reload } = useLoad(async () => {
    const { data: bookings } = await supabase.from('bookings').select('*').eq(column, userId).eq('status', 'in_progress');
    const bs = (bookings ?? []) as Booking[];
    const { data: jobs } = bs.length ? await supabase.from('jobs').select('id, title, duration_minutes').in('id', bs.map((b) => b.job_id)) : { data: [] };
    return { bookings: bs, jobs: (jobs ?? []) as Pick<Job, 'id' | 'title' | 'duration_minutes'>[] };
  }, [userId, column]);
  useRealtime('bookings', `${column}=eq.${userId}`, reload);

  const lead = (settings?.reminder_minutes ?? 5) * 60_000;
  const [lh, lm] = (settings?.lunch_time ?? '13:00').split(':').map(Number);

  useEffect(() => {
    if (!data?.bookings.length) return;
    const now = Date.now();
    const dues: Due[] = [];
    for (const b of data.bookings) {
      const job = data.jobs.find((j) => j.id === b.job_id);
      if (!job || !b.check_in_at) continue;
      const start = new Date(b.check_in_at).getTime();
      const end = start + (job.duration_minutes + b.extra_minutes_approved) * 60_000;
      dues.push({ bookingId: b.id, kind: 'end', at: end, title: job.title });
      if (job.duration_minutes >= FULL_DAY) {
        const lunch = new Date();
        lunch.setHours(lh ?? 13, lm ?? 0, 0, 0);
        if (lunch.getTime() > start && lunch.getTime() < end) dues.push({ bookingId: b.id, kind: 'lunch', at: lunch.getTime(), title: job.title });
      }
    }
    const fire = (d: Due) => {
      if (alreadyShown(d.bookingId, d.kind)) return;
      markShown(d.bookingId, d.kind);
      rpc('log_work_reminder', { p_booking: d.bookingId, p_kind: d.kind }).catch(() => undefined);
      setShown(d);
    };
    const timers = dues.flatMap((d) => {
      const wait = d.at - lead - now;
      if (d.at <= now) return []; // already past: nothing to remind
      if (wait <= 0) {
        fire(d);
        return [];
      }
      return wait < 86_400_000 ? [setTimeout(() => fire(d), wait)] : [];
    });
    return () => timers.forEach(clearTimeout);
  }, [data, lead, lh, lm]);

  // Ring until the reminder is closed, at most 20 seconds.
  useEffect(() => {
    if (!shown) return;
    return startRinging(20_000);
  }, [shown]);

  if (!shown) return null;
  const Icon = shown.kind === 'lunch' ? UtensilsCrossed : AlarmClock;
  return (
    <Modal open onClose={() => setShown(null)}>
      <div className="flex flex-col items-center text-center">
        <div className="flex size-16 items-center justify-center rounded-full bg-brand-500 text-white shadow-lg shadow-brand-500/40">
          <Icon className="size-8" />
        </div>
        <h2 className="mt-3 text-xl font-extrabold text-brand-600">
          {shown.kind === 'lunch' ? t('reminder_lunch_title') : t('reminder_end_title')}
        </h2>
        <p className="mt-1 text-sm text-muted">
          {t(shown.kind === 'lunch' ? 'reminder_lunch_sub' : 'reminder_end_sub', { job: shown.title, time: timeOnly(new Date(shown.at).toISOString()) })}
        </p>
        <Button full className="mt-4" onClick={() => setShown(null)}>{t('ok_got_it')}</Button>
      </div>
    </Modal>
  );
}
