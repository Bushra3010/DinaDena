'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import {
  CircleCheck, Clock, IndianRupee, MapPin, Navigation, ShieldCheck,
  Banknote, QrCode, Timer, TriangleAlert, Wallet, Weight,
} from 'lucide-react';
import { ChatButton } from '@/components/BookingChat';
import { CategoryIcon } from '@/components/CategoryIcon';
import { ComplaintButton } from '@/components/ComplaintButton';
import { MapView } from '@/components/Map';
import {
  Alert, Avatar, Button, Card, Empty, KeyValue, LinkButton, Modal, OtpBoxes, PageLoader, RatingInput, SectionTitle, Stars,
  StatusPill, Textarea, TopBar,
} from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { dateOnly, dateTime, duration, elapsed, rupees, timeOnly } from '@/lib/format';
import { distanceKm } from '@/lib/geo';
import { useCategories, useLoad, useRealtime, useTick } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n';
import { rpc, supabase } from '@/lib/supabase';
import type {
  Booking, CheckoutPreview, CustomerLocation, Job, LedgerEntry, Payment, Review, WorkerCancelStatus, WorkerLocation,
} from '@/lib/types';

const EXTRA_MIN = 30;

export default function WorkerBooking() {
  const { id } = useParams<{ id: string }>();
  const { profile } = useAuth();
  const { t } = useI18n();
  const categories = useCategories();
  const [otp, setOtp] = useState('');
  const [payMethod, setPayMethod] = useState<PayReceived | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data, loading, reload } = useLoad(async () => {
    const { data: b } = await supabase.from('bookings').select('*').eq('id', id).maybeSingle();
    if (!b) return null;
    const booking = b as Booking;
    const [{ data: job }, { data: mates }, { data: cust }, { data: loc }, { data: ledger }, { data: review }, { data: paid }, { data: custLoc }] = await Promise.all([
      supabase.from('jobs').select('*').eq('id', booking.job_id).single(),
      supabase.from('bookings').select('id, worker_id, status').eq('job_id', booking.job_id),
      supabase.from('public_profiles').select('full_name, avatar_url').eq('id', booking.customer_id).maybeSingle(),
      supabase.from('worker_locations').select('*').eq('booking_id', id).order('recorded_at', { ascending: false }).limit(1),
      supabase.from('wallet_ledger').select('*').eq('user_id', profile!.id).order('created_at', { ascending: false }).limit(5),
      supabase.from('reviews').select('*').eq('booking_id', id).eq('from_user', profile!.id).maybeSingle(),
      supabase.from('payments').select('method, amount').eq('booking_id', id).eq('status', 'success').order('created_at', { ascending: false }).limit(1),
      supabase.from('customer_locations').select('*').eq('booking_id', id).order('recorded_at', { ascending: false }).limit(1),
    ]);
    return {
      booking, job: job as Job, mates: (mates ?? []) as Pick<Booking, 'id' | 'worker_id' | 'status'>[],
      customer: cust, loc: (loc?.[0] ?? null) as WorkerLocation | null, ledger: (ledger ?? []) as LedgerEntry[],
      review: review as Review | null,
      payment: (paid?.[0] ?? null) as Pick<Payment, 'method' | 'amount'> | null,
      customerLoc: (custLoc?.[0] ?? null) as CustomerLocation | null,
    };
  }, [id]);
  useRealtime('bookings', `id=eq.${id}`, reload);
  useRealtime('worker_locations', `booking_id=eq.${id}`, reload);
  useRealtime('customer_locations', `booking_id=eq.${id}`, reload);
  const b = data?.booking;
  const now = useTick(1000, b?.status === 'in_progress');

  if (loading && !data) return <PageLoader />;
  if (!data || !b) return <><TopBar title="" back="/w" /><Empty title={t('something_wrong')} /></>;

  const { job, mates, customer, loc, ledger, review, payment, customerLoc } = data;
  const cat = categories.find((c) => c.id === job.category_id);
  const filled = mates.filter((m) => ['accepted', 'on_the_way', 'in_progress', 'completed'].includes(m.status)).length;
  const arrived = loc ? distanceKm(loc, job) < 0.25 : false;

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }


  const verifyOtp = () => act('otp', async () => {
    const r = await rpc<{ ok: boolean; error?: string; attempts_left?: number; locked_until?: string }>('verify_attendance_otp', {
      p_booking: id, p_otp: otp, p_lat: loc?.lat ?? null, p_lng: loc?.lng ?? null,
      p_payment_method: b.status === 'in_progress' ? payMethod : null,
    });
    setOtp('');
    if (!r.ok) {
      if (r.error === 'payment_required') throw new Error(t('choose_payment_received'));
      if (r.error === 'wrong_otp') throw new Error(t('wrong_otp', { n: r.attempts_left ?? 0 }));
      if (r.error === 'locked') throw new Error(t('otp_locked', { time: timeOnly(r.locked_until!) }));
      if (r.error === 'otp_not_issued') throw new Error(b.status === 'in_progress' ? t('share_otp_end', { name: '' }) : t('share_otp_start', { name: '' }));
      throw new Error(r.error);
    }
  });

  const navigateUrl = `https://www.google.com/maps/dir/?api=1&destination=${job.lat},${job.lng}`;
  const title = b.status === 'completed' ? t('job_completed_w')
    : b.status === 'in_progress' ? t('active_work')
      : b.status === 'on_the_way' ? t('check_in_at_location') : job.title;

  const customerCard = (
    <Card className="flex items-center gap-3 p-3.5">
      <Avatar name={customer?.full_name} url={customer?.avatar_url} size={44} />
      <div className="flex-1">
        <p className="text-xs text-muted">{t('customer')}</p>
        <p className="font-semibold">{customer?.full_name}</p>
      </div>
      {['requested', 'accepted', 'on_the_way', 'in_progress'].includes(b.status) && (
        <ChatButton bookingId={id} name={customer?.full_name} />
      )}
    </Card>
  );

  const jobCard = (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <CategoryIcon icon={cat?.icon} boxed />
        <div className="min-w-0 flex-1">
          <p className="font-bold">{job.title}</p>
          <p className="mt-1 text-3xl font-bold tracking-tight text-brand-500">{rupees(b.amount - b.worker_commission)} <span className="text-sm font-normal text-muted">{t('you_get')}</span></p>
        </div>
        <StatusPill status={b.status} />
      </div>
      {job.description && <p className="mt-2 text-sm text-muted">{job.description}</p>}
      <div className="mt-3 space-y-1.5 text-sm">
        <p className="flex items-start gap-2"><MapPin className="mt-0.5 size-4 shrink-0 text-muted" />{job.address}</p>
        <p className="flex items-center gap-2"><Clock className="size-4 text-muted" />{dateTime(job.start_at)} · {duration(job.duration_minutes)}</p>
        {job.weight_tonnes != null && <p className="flex items-center gap-2"><Weight className="size-4 text-muted" />{t('tonnes', { n: job.weight_tonnes })} · {t('fixed_price')}</p>}
        <p className="flex items-center gap-2"><IndianRupee className="size-4 text-muted" />{t('commission_line', { amount: rupees(b.amount), fee: rupees(b.worker_commission), n: Math.round((b.worker_commission / Math.max(b.amount, 1)) * 100) })}</p>
      </div>
    </Card>
  );

  return (
    <div className="pb-8">
      <TopBar title={title} back="/w" sub={job.code} />
      <div className="space-y-4 p-4">
        {error && <Alert tone="red" icon={<TriangleAlert className="size-4" />}>{error}</Alert>}

        {['rejected', 'expired', 'cancelled'].includes(b.status) && (
          <Alert tone="amber" title={t(b.status === 'cancelled' ? (b.cancelled_by === 'worker' ? 'you_cancelled' : 'job_cancelled') : b.status === 'expired' ? 'booking_expired' : 'booking_rejected')} />
        )}

        {b.status === 'requested' && (
          <>
            {jobCard}
            {customerCard}
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" size="lg" loading={busy === 'decline'} onClick={() => act('decline', () => rpc('respond_booking', { p_booking: id, p_accept: false }))}>{t('decline')}</Button>
              <Button size="lg" loading={busy === 'accept'} onClick={() => act('accept', () => rpc('respond_booking', { p_booking: id, p_accept: true }))}>{t('accept_job')}</Button>
            </div>
          </>
        )}

        {b.status === 'accepted' && (
          <>
            <div className="flex flex-col items-center py-2 text-center">
              <CircleCheck className="size-16 text-emerald-500" />
              <h2 className="mt-2 text-xl font-extrabold text-emerald-700">{t('your_spot_confirmed')}</h2>
              {job.workers_needed > 1 && <p className="text-sm text-muted">{t('slots_filled', { n: filled, m: job.workers_needed })}</p>}
            </div>
            {job.workers_needed > 1 && (
              <div className="h-2 overflow-hidden rounded-full bg-slate-200">
                <div className="h-full rounded-full bg-brand-500" style={{ width: `${(filled / job.workers_needed) * 100}%` }} />
              </div>
            )}
            {/* The customer's work location, shared as soon as the worker is hired. */}
            <section>
              <p className="mb-1.5 flex items-center gap-1.5 text-sm font-semibold"><MapPin className="size-4 text-brand-500" />{t('customer_location')}</p>
              <MapView className="h-44" center={job} markers={[{ id: 'job', lat: job.lat, lng: job.lng, kind: 'job', tooltip: job.address }]} />
            </section>
            {jobCard}
            {customerCard}
            <div className="grid grid-cols-2 gap-2">
              <a href={navigateUrl} target="_blank" rel="noreferrer"
                className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-brand-500 px-4 text-sm font-semibold text-white">
                <Navigation className="size-4" />{t('navigate')}
              </a>
              <ChatButton bookingId={id} name={customer?.full_name} size="md" label={t('chat_customer')} />
            </div>
            <Button size="lg" full variant="dark" loading={busy === 'trip'} onClick={() => act('trip', () => rpc('start_trip', { p_booking: id }))}>{t('start_trip')}</Button>
            <PartnerCancel bookingId={id} onCancelled={reload} />
          </>
        )}

        {b.status === 'on_the_way' && (
          <>
            <MapView className="h-52" center={job} markers={[
              { id: 'job', lat: job.lat, lng: job.lng, kind: 'job' },
              ...(loc ? [{ id: 'me', lat: loc.lat, lng: loc.lng, kind: 'me' as const }] : []),
              // The customer's phone shares its live position while the partner is on the way.
              ...(customerLoc ? [{ id: 'customer', lat: customerLoc.lat, lng: customerLoc.lng, kind: 'home' as const, tooltip: t('customer_live'), permanent: true }] : []),
            ]} route={loc ? [loc, customerLoc ?? job] : undefined} />
            {customerLoc && loc && (
              <p className="flex items-center gap-1.5 text-sm font-semibold text-violet-700">
                <Navigation className="size-4" />{t('customer_is_km_away', { km: distanceKm(loc, customerLoc).toFixed(1) })}
              </p>
            )}
            {arrived ? (
              <Alert tone="green" icon={<CircleCheck className="size-4" />}>{t('you_have_arrived')}</Alert>
            ) : (
              <Alert tone="blue" icon={<Navigation className="size-4" />}>
                {loc ? `${distanceKm(loc, job).toFixed(1)} km · ` : ''}{t('sharing_location')}
              </Alert>
            )}
            <Card className="flex items-start gap-2 p-3.5 text-sm"><MapPin className="mt-0.5 size-4 shrink-0 text-brand-500" />{job.address}</Card>
            <p className="flex items-start gap-2 rounded-2xl bg-sky-50 p-3 text-xs text-sky-900"><ShieldCheck className="size-4 shrink-0" />{t('location_privacy')}</p>
            <OtpCard label={t('enter_start_otp')} otp={otp} setOtp={setOtp} busy={busy === 'otp'} onSubmit={verifyOtp} cta={t('check_in_start')} />
            {customerCard}
            <PartnerCancel bookingId={id} onCancelled={reload} />
          </>
        )}

        {b.status === 'in_progress' && (
          <>
            {jobCard}
            <Card className="worker-timer p-5">
              <p className="mb-2 font-bold">{t('work_in_progress')}</p>
              <div className="flex items-center gap-4">
                <Timer className="size-9 text-brand-600" />
                <div className="flex-1">
                  <p className="text-xs text-muted">{t('elapsed_time')}</p>
                  <p className="text-5xl font-bold tracking-tight tabular-nums">{elapsed(b.check_in_at!, now)}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-muted">{t('estimated_time')}</p>
                  <p className="font-bold">{duration(job.duration_minutes + b.extra_minutes_approved)}</p>
                </div>
              </div>
            </Card>
            {customerCard}
            <Card className="flex items-center gap-3 p-4"><Wallet className="size-12 rounded-full bg-brand-50 p-3 text-brand-500" /><div><p className="text-sm font-bold">{t('expected_earnings')}</p><p className="mt-1 text-3xl font-bold text-brand-500">{rupees(b.amount - b.worker_commission + Math.ceil(((cat?.hourly_rate ?? 0) * b.extra_minutes_approved) / 60))} <span className="text-sm font-normal text-muted">{t('you_get')}</span></p></div></Card>
            {job.weight_tonnes == null && <Card className="border-brand-200 bg-brand-50 p-4">
              <p className="font-bold text-sky-900">{t('need_more_time')}</p>
              {b.extra_minutes_requested > 0 ? (
                <p className="mt-1 text-sm text-sky-900">{t('extra_pending', { n: b.extra_minutes_requested })}</p>
              ) : (
                <>
                  <p className="mt-1 text-sm text-sky-900">{t('extra_time_hint', { n: EXTRA_MIN, amount: rupees(Math.ceil(((cat?.hourly_rate ?? 0) * EXTRA_MIN) / 60)) })}</p>
                  <Button variant="outline" size="sm" full className="mt-3 border-sky-300 text-sky-800" loading={busy === 'extra'}
                    onClick={() => act('extra', () => rpc('request_extra_time', { p_booking: id, p_minutes: EXTRA_MIN }))}>
                    {t('request_extra', { n: EXTRA_MIN })}
                  </Button>
                </>
              )}
              {b.extra_minutes_approved > 0 && <p className="mt-2 text-sm font-semibold text-emerald-700">{t('extra_approved', { n: b.extra_minutes_approved })}</p>}
            </Card>}
            <EndWorkCard bookingId={id} otp={otp} setOtp={setOtp} method={payMethod} setMethod={setPayMethod}
              busy={busy === 'otp'} onSubmit={verifyOtp} />
          </>
        )}

        {b.status === 'completed' && (
          <>
            <div className="flex flex-col items-center py-2 text-center">
              <CircleCheck className="size-16 text-emerald-500" />
              <h2 className="mt-2 text-xl font-extrabold text-emerald-700">{t('work_completed')}</h2>
              <p className="text-sm text-muted">{t('thank_you_work')}</p>
            </div>
            <Card className="p-4">
              <div className="grid grid-cols-2 gap-3">
                <div><p className="text-xs text-muted">{t('base_payment')}</p><p className="text-lg font-bold">{rupees(job.rate_per_worker)}</p></div>
                <div><p className="text-xs text-muted">{t('overtime_payment')}</p><p className="text-lg font-bold">{rupees(Math.max(0, b.amount - job.rate_per_worker))}</p></div>
              </div>
              <div className="mt-3 border-t border-line pt-3">
                <KeyValue k={t('job_amount')} v={rupees(b.amount)} />
                <KeyValue k={t('kamvale_commission')} v={`− ${rupees(b.worker_commission)}`} />
                <KeyValue strong k={t('total_earned')} v={rupees(b.amount - b.worker_commission)} />
              </div>
            </Card>
            {b.paid_at
              ? <Alert tone="green" icon={<CircleCheck className="size-5" />} title={payment
                ? t('payment_received_by', { amount: rupees(payment.amount), method: t(`received_${payment.method === 'cash' ? 'cash' : 'upi'}`) })
                : t('payment_received')}>{dateOnly(b.paid_at)} {timeOnly(b.paid_at)}</Alert>
              : <Alert tone="amber" icon={<Clock className="size-5" />} title={t('payout_pending')}>{t('payout_pending_sub')}</Alert>}
            <RateCustomer bookingId={id} existing={review} name={customer?.full_name ?? ''} onDone={reload} />
            <Card className="p-4">
              <SectionTitle action={<LinkButton href="/w/earnings" variant="ghost" size="sm">{t('view_all')}</LinkButton>}>{t('recent_transactions')}</SectionTitle>
              {ledger.map((l) => <KeyValue key={l.id} k={dateOnly(l.created_at)} v={<span className={l.amount < 0 ? 'text-red-600' : 'text-emerald-700'}>{rupees(l.amount)}</span>} />)}
            </Card>
            <ComplaintButton jobId={job.id} bookingId={id} label={t('report_issue')} variant="danger" />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * A partner may cancel an accepted job a limited number of times (2 by default). Once used up,
 * they must complete a job before they can cancel again.
 */
function PartnerCancel({ bookingId, onCancelled }: { bookingId: string; onCancelled: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { data: st } = useLoad(() => rpc<WorkerCancelStatus>('worker_cancel_status'), [bookingId]);
  if (!st) return null;
  const left = Math.max(0, st.limit - st.used);
  if (left === 0) {
    return <p className="rounded-2xl bg-amber-50 p-3 text-center text-xs font-semibold text-amber-900">{t('must_complete', { n: st.limit })}</p>;
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="w-full py-2 text-center text-sm font-semibold text-red-600">
        {t('partner_cancel', { n: left })}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={t('partner_cancel_title')}>
        <p className="text-sm text-muted">{left === 1 ? t('partner_cancel_last', { n: st.limit }) : t('partner_cancel_sub', { n: left })}</p>
        {error && <Alert tone="red" className="mt-3">{error}</Alert>}
        <div className="mt-4 grid grid-cols-2 gap-2">
          <Button variant="outline" onClick={() => setOpen(false)}>{t('back')}</Button>
          <Button variant="danger" loading={busy} onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await rpc('worker_cancel_booking', { p_booking: bookingId });
              setOpen(false);
              onCancelled();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}>{t('partner_cancel_confirm')}</Button>
        </div>
      </Modal>
    </>
  );
}

type PayReceived = 'cash' | 'worker_upi';

/**
 * Ending the work: the partner sees what to collect, records how they were paid (cash or UPI to
 * their own QR), then enters the customer's end OTP. The job ends and is marked paid together.
 */
function EndWorkCard({ bookingId, otp, setOtp, method, setMethod, busy, onSubmit }: {
  bookingId: string; otp: string; setOtp: (v: string) => void; method: PayReceived | null;
  setMethod: (m: PayReceived) => void; busy: boolean; onSubmit: () => void;
}) {
  const { t } = useI18n();
  // Refresh now and then: time-billed jobs grow with approved overtime.
  const tick = useTick(30_000, true);
  const { data: p } = useLoad(() => rpc<CheckoutPreview>('checkout_preview', { p_booking: bookingId }), [bookingId, Math.floor(tick / 30_000)]);
  return (
    <Card className="space-y-4 p-4">
      <div>
        <p className="text-sm font-bold">{t('collect_from_customer')}</p>
        <p className="mt-1 text-4xl font-bold tracking-tight text-brand-500">{p ? rupees(p.collect) : '…'}</p>
        {p && (
          <div className="mt-2 text-sm">
            <KeyValue k={t('job_amount')} v={rupees(p.labour)} />
            <KeyValue k={t('platform_fee')} v={rupees(p.service_fee)} />
            {p.cancellation_charges > 0 && <KeyValue k={t('cancellation_charges')} v={rupees(p.cancellation_charges)} />}
            <p className="mt-1 text-xs text-muted">{t('you_keep_after_fees', { amount: rupees(p.take_home) })}</p>
          </div>
        )}
      </div>
      <div>
        <p className="mb-2 text-sm font-semibold">{t('how_were_you_paid')}</p>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t('how_were_you_paid')}>
          {([['cash', Banknote, t('cash_received')], ['worker_upi', QrCode, t('upi_received')]] as const).map(([v, Icon, label]) => (
            <button key={v} type="button" role="radio" aria-checked={method === v} onClick={() => setMethod(v)}
              className={`flex flex-col items-center gap-1.5 rounded-xl border-2 p-3 text-sm font-semibold ${method === v ? 'border-brand-500 bg-brand-50' : 'border-line bg-white'}`}>
              <Icon className="size-6 text-brand-600" />{label}
            </button>
          ))}
        </div>
      </div>
      <p className="text-center font-bold">{t('enter_end_otp')}</p>
      <OtpBoxes length={4} value={otp} onChange={setOtp} />
      <Button size="lg" full variant="danger" loading={busy} disabled={otp.length !== 4 || !method} onClick={onSubmit}>{t('end_work')}</Button>
      {!method && <p className="text-center text-xs text-muted">{t('choose_payment_received')}</p>}
    </Card>
  );
}

function OtpCard({ label, otp, setOtp, busy, onSubmit, cta, danger }: {
  label: string; otp: string; setOtp: (v: string) => void; busy: boolean; onSubmit: () => void; cta: string; danger?: boolean;
}) {
  return (
    <Card className="space-y-4 p-4">
      <p className="text-center font-bold">{label}</p>
      <OtpBoxes length={4} value={otp} onChange={setOtp} />
      <Button size="lg" full variant={danger ? 'danger' : 'primary'} loading={busy} disabled={otp.length !== 4} onClick={onSubmit}>{cta}</Button>
    </Card>
  );
}

function RateCustomer({ bookingId, existing, name, onDone }: { bookingId: string; existing: Review | null; name: string; onDone: () => void }) {
  const { t } = useI18n();
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Card className="p-4">
      <SectionTitle>{t('your_rating')} · {name}</SectionTitle>
      {existing ? <Stars value={existing.rating} /> : (
        <div className="space-y-2">
          <RatingInput value={rating} onChange={setRating} />
          {rating > 0 && (
            <>
              <Textarea aria-label={t('write_review')} placeholder={t('write_review')} value={comment} onChange={(e) => setComment(e.target.value)} />
              {error && <p className="text-xs text-red-600">{error}</p>}
              <Button size="sm" loading={busy} onClick={async () => {
                setBusy(true);
                try {
                  await rpc('submit_review', { p_booking: bookingId, p_rating: rating, p_comment: comment });
                  onDone();
                } catch (e) {
                  setError((e as Error).message);
                  setBusy(false);
                }
              }}>{t('submit_review')}</Button>
            </>
          )}
        </div>
      )}
    </Card>
  );
}
