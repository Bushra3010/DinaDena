'use client';

import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { Banknote, CircleCheck, CircleX, IndianRupee, QrCode, ShieldCheck, Smartphone } from 'lucide-react';
import { LogoMark } from '@/components/Logo';
import { Alert, Button, Card, cx, KeyValue, PageLoader, Spinner, TopBar } from '@/components/ui';
import { dateOnly, rupees, timeOnly } from '@/lib/format';
import { useLoad } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n';
import { rpc, supabase } from '@/lib/supabase';
import type { Booking, CancellationStatus, Job, PaymentMethod, WorkerPaymentInfo } from '@/lib/types';

type Result = { success: boolean; amount: number; payment_ref: string; order_id: string; paid_at: string; method: PaymentMethod };

// Three ways to pay: the platform UPI gateway (dummy now, Razorpay later), the worker's own
// UPI QR, or cash to the worker. The database function decides the amount and marks bookings
// paid; for direct payments the worker owes Kamvale the platform fee.
export default function PayPage() {
  const { id } = useParams<{ id: string }>();
  const { t } = useI18n();
  const router = useRouter();
  const [method, setMethod] = useState<PaymentMethod>('upi');
  const [stage, setStage] = useState<'choose' | 'processing' | 'done'>('choose');
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data, loading } = useLoad(async () => {
    const [{ data: job }, { data: bookings }] = await Promise.all([
      supabase.from('jobs').select('*').eq('id', id).single(),
      supabase.from('bookings').select('*').eq('job_id', id).eq('status', 'completed').is('paid_at', null),
    ]);
    const [info, status] = await Promise.all([
      rpc<WorkerPaymentInfo[]>('get_worker_payment_info', { p_job: id }).catch(() => []),
      rpc<CancellationStatus>('my_cancellation_status').catch(() => null),
    ]);
    return { job: job as Job, bookings: (bookings ?? []) as Booking[], info, dues: status?.dues ?? 0 };
  }, [id]);

  if (loading || !data) return <PageLoader />;
  // Unpaid cancellation charges are collected with this payment, on the first partner's share.
  const dues = data.bookings.length ? data.dues : 0;
  const firstId = [...data.bookings].sort((x, y) => (x.created_at < y.created_at ? -1 : 1))[0]?.id;
  const due = data.bookings.reduce((s, b) => s + b.amount + b.platform_fee, 0) + dues;
  const unpaidIds = data.bookings.map((b) => b.id);
  const payees = data.info.filter((i) => unpaidIds.includes(i.booking_id));
  const canWorkerUpi = payees.length > 0 && payees.every((p) => p.upi_qr_url || p.upi_id);
  const canCash = payees.length > 0 && payees.every((p) => p.accepts_cash);
  const owed = (bookingId: string) => {
    const b = data.bookings.find((x) => x.id === bookingId);
    return b ? b.amount + b.platform_fee + (b.id === firstId ? dues : 0) : 0;
  };

  async function pay(success: boolean) {
    setStage('processing');
    setError(null);
    await new Promise((r) => setTimeout(r, 1400));
    try {
      const r = await rpc<Result>('mock_pay_job', { p_job: id, p_success: success, p_method: method });
      setResult(r);
      setStage('done');
    } catch (e) {
      setError((e as Error).message);
      setStage('choose');
    }
  }

  if (stage === 'done' && result) {
    return (
      <div className="flex min-h-dvh flex-col bg-white">
        <div className="flex flex-1 flex-col items-center px-6 pt-16 text-center">
          {result.success ? <CircleCheck className="size-20 text-emerald-500" /> : <CircleX className="size-20 text-red-500" />}
          <h1 className="mt-4 text-2xl font-extrabold">{result.success ? t('payment_success') : t('payment_failed')}</h1>
          {result.success ? <p className="mt-1 text-3xl font-black">{rupees(result.amount)}</p> : <p className="mt-1 text-muted">{t('payment_failed_sub')}</p>}
          {result.success && <p className="mt-1 text-sm text-muted">{t(`method_${result.method ?? 'upi'}`)}</p>}
          {result.success && (
            <Card className="mt-8 w-full p-4 text-left">
              <KeyValue k={t('payment_ref')} v={<span className="font-mono text-xs">{result.payment_ref}</span>} />
              <KeyValue k={t('order_id')} v={<span className="font-mono text-xs">{result.order_id}</span>} />
              <KeyValue k={t('paid_on')} v={`${dateOnly(result.paid_at)} ${timeOnly(result.paid_at)}`} />
              <KeyValue k="Job" v={data.job.code} />
            </Card>
          )}
        </div>
        <div className="space-y-2 p-4">
          {result.success
            ? <Button size="lg" full onClick={() => router.replace(`/c/jobs/${id}`)}>{t('done')}</Button>
            : <>
                <Button size="lg" full onClick={() => { setStage('choose'); setResult(null); }}>{t('retry')}</Button>
                <Button variant="ghost" full onClick={() => router.replace(`/c/jobs/${id}`)}>{t('back')}</Button>
              </>}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-dvh bg-brand-50">
      <TopBar title={method === 'upi' ? t('upi_gateway') : t('payment_method')} back={`/c/jobs/${id}`} />
      <div className="space-y-4 p-4">
        <Card className="flex items-center gap-3 p-4">
          <LogoMark className="size-10" />
          <div className="flex-1">
            <p className="font-bold">Kamvale</p>
            <p className="text-xs text-muted">{data.job.code} · {data.bookings.length} {data.bookings.length > 1 ? t('workers') : t('worker')}</p>
          </div>
          <p className="text-2xl font-black">{rupees(due)}</p>
        </Card>
        {dues > 0 && <Alert tone="amber">{t('dues_included', { amount: rupees(dues) })}</Alert>}

        {due === 0 ? <Alert tone="green">{t('paid')}</Alert> : (
          <>
            <Card className="p-4">
              <p className="mb-3 text-sm font-semibold">{t('payment_method')}</p>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { v: 'upi' as const, icon: Smartphone, label: t('method_upi'), ok: true },
                  { v: 'worker_upi' as const, icon: QrCode, label: t('method_worker_upi'), ok: canWorkerUpi },
                  { v: 'cash' as const, icon: Banknote, label: t('method_cash'), ok: canCash },
                ].map((m) => (
                  <button key={m.v} type="button" onClick={() => setMethod(m.v)} aria-pressed={method === m.v} disabled={!m.ok}
                    className={cx('flex flex-col items-center gap-2 rounded-xl border-2 p-3 text-center text-xs font-semibold disabled:opacity-40',
                      method === m.v ? 'border-brand-500 bg-brand-50' : 'border-line bg-white')}>
                    <m.icon className="size-7 text-brand-600" />{m.label}
                  </button>
                ))}
              </div>

              {method === 'worker_upi' && (
                <div className="mt-4 space-y-4">
                  <p className="text-xs text-muted">{t('pay_worker_qr_sub')}</p>
                  {payees.map((p) => (
                    <div key={p.booking_id} className="flex flex-col items-center gap-2 rounded-xl border border-line p-3 text-center">
                      <p className="text-sm font-bold">{p.full_name} · {rupees(owed(p.booking_id))}</p>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      {p.upi_qr_url ? <img src={p.upi_qr_url} alt={`${p.full_name} UPI QR`} className="size-44 rounded-lg object-contain ring-1 ring-line" />
                        : <p className="text-xs text-muted">{t('no_qr_use_id')}</p>}
                      {p.upi_id && <p className="font-mono text-sm">{p.upi_id}</p>}
                    </div>
                  ))}
                </div>
              )}

              {method === 'cash' && (
                <div className="mt-4 space-y-2">
                  <p className="text-xs text-muted">{t('pay_cash_sub')}</p>
                  {payees.map((p) => <KeyValue key={p.booking_id} k={p.full_name ?? ''} v={rupees(owed(p.booking_id))} />)}
                </div>
              )}
            </Card>

            {method === 'upi' && <Alert tone="blue" icon={<IndianRupee className="size-4" />}>{t('demo_gateway_hint')}</Alert>}
            {error && <Alert tone="red">{error}</Alert>}

            {stage === 'processing' ? (
              <Card className="flex flex-col items-center gap-3 p-8">
                <Spinner className="size-10" />
                <p className="font-semibold">{t('processing')}</p>
              </Card>
            ) : method === 'upi' ? (
              <div className="space-y-2">
                <Button size="lg" full variant="success" onClick={() => pay(true)}>{t('simulate_success')} · {rupees(due)}</Button>
                <Button size="lg" full variant="danger" onClick={() => pay(false)}>{t('simulate_failure')}</Button>
              </div>
            ) : (
              <Button size="lg" full variant="success" onClick={() => pay(true)}>
                {t(method === 'cash' ? 'confirm_paid_cash' : 'confirm_paid_upi', { amount: rupees(due) })}
              </Button>
            )}
          </>
        )}
        {method === 'upi' && <p className="flex items-center justify-center gap-1.5 text-xs text-muted"><ShieldCheck className="size-3.5" />{t('secure_payment')}</p>}
      </div>
    </div>
  );
}
