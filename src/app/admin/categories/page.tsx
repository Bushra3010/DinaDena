'use client';

import { useState } from 'react';
import { Plus } from 'lucide-react';
import { PageHeader, Table, Td } from '@/components/admin/AdminShell';
import { CategoryIcon, ICON_NAMES } from '@/components/CategoryIcon';
import { Alert, Button, Card, Field, Input, Modal, PageLoader, SectionTitle, Select, Toggle } from '@/components/ui';
import { fetchCategories, useLoad } from '@/lib/hooks';
import { supabase } from '@/lib/supabase';
import type { Category, Settings } from '@/lib/types';

export default function Categories() {
  const [editing, setEditing] = useState<Partial<Category> | null>(null);
  const { data, loading, reload } = useLoad(async () => {
    const [cats, { data: settings }] = await Promise.all([
      fetchCategories(true),
      supabase.from('app_settings').select('*').eq('id', 1).single(),
    ]);
    return { cats, settings: settings as Settings };
  }, []);

  return (
    <>
      <PageHeader title="Categories & Pricing" sub="Trades and the rates customers are charged. Only admins can change rates."
        actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing({ active: true, icon: 'hammer', daily_rate: 800, hourly_rate: 200 })}>Add category</Button>} />
      {loading && !data ? <PageLoader /> : data && (
        <div className="grid gap-4 xl:grid-cols-3">
          <div className="xl:col-span-2">
            <Table empty={!data.cats.length} head={['Trade', 'Daily rate (8h)', 'Hourly (quick jobs)', 'Per tonne', 'Active', '']}>
              {data.cats.map((c) => (
                <tr key={c.id}>
                  <Td><div className="flex items-center gap-2"><CategoryIcon icon={c.icon} boxed className="size-9 rounded-xl" /><span className="font-medium">{c.name_en}</span></div></Td>
                  <Td className="tabular-nums">₹{c.daily_rate}</Td>
                  <Td className="tabular-nums">₹{c.hourly_rate}</Td>
                  <Td className="tabular-nums">{c.price_unit === 'tonne' ? `₹${c.tonne_rate}` : '—'}</Td>
                  <Td><Toggle checked={c.active} label={`${c.name_en} active`} onChange={async (v) => { await supabase.from('categories').update({ active: v }).eq('id', c.id); reload(); }} /></Td>
                  <Td><Button size="sm" variant="outline" onClick={() => setEditing(c)}>Edit</Button></Td>
                </tr>
              ))}
            </Table>
          </div>
          <SettingsCard settings={data.settings} onSaved={reload} />
        </div>
      )}
      {editing && <CategoryModal value={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); }} />}
    </>
  );
}

function CategoryModal({ value, onClose, onSaved }: { value: Partial<Category>; onClose: () => void; onSaved: () => void }) {
  const [c, setC] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Category>) => setC((x) => ({ ...x, ...patch }));

  async function save() {
    if (!c.name_en?.trim() || !c.daily_rate || !c.hourly_rate) return setError('All fields are required.');
    if (c.price_unit === 'tonne' && !c.tonne_rate) return setError('Set the rate per tonne.');
    setBusy(true);
    const row = {
      name_en: c.name_en.trim(), icon: c.icon ?? 'hammer',
      daily_rate: c.daily_rate, hourly_rate: c.hourly_rate, active: c.active ?? true,
      price_unit: c.price_unit ?? 'time', tonne_rate: c.price_unit === 'tonne' ? c.tonne_rate : null,
    };
    const { error } = c.id
      ? await supabase.from('categories').update(row).eq('id', c.id)
      : await supabase.from('categories').insert({ ...row, slug: row.name_en.toLowerCase().replace(/[^a-z0-9]+/g, '-'), sort: 99 });
    setBusy(false);
    if (error) setError(error.message);
    else onSaved();
  }

  return (
    <Modal open onClose={onClose} title={c.id ? `Edit ${value.name_en}` : 'Add category'}>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2"><Field label="Name" htmlFor="f1"><Input id="f1" value={c.name_en ?? ''} onChange={(e) => set({ name_en: e.target.value })} /></Field></div>
          <Field label="Daily rate ₹" htmlFor="f3"><Input id="f3" inputMode="numeric" value={c.daily_rate ?? ''} onChange={(e) => set({ daily_rate: Number(e.target.value.replace(/\D/g, '')) })} /></Field>
          <Field label="Hourly rate ₹" htmlFor="f4"><Input id="f4" inputMode="numeric" value={c.hourly_rate ?? ''} onChange={(e) => set({ hourly_rate: Number(e.target.value.replace(/\D/g, '')) })} /></Field>
          <Field label="Priced by" htmlFor="f9">
            <Select id="f9" value={c.price_unit ?? 'time'} onChange={(e) => set({ price_unit: e.target.value as 'time' | 'tonne' })}>
              <option value="time">Time (hour / day)</option>
              <option value="tonne">Weight (per tonne)</option>
            </Select>
          </Field>
          {c.price_unit === 'tonne' && (
            <Field label="Rate per tonne ₹" htmlFor="f10"><Input id="f10" inputMode="numeric" value={c.tonne_rate ?? ''} onChange={(e) => set({ tonne_rate: Number(e.target.value.replace(/\D/g, '')) || null })} /></Field>
          )}
        </div>
        <Field label="Icon" htmlFor="f5">
          <div className="flex items-center gap-2">
            <CategoryIcon icon={c.icon} boxed className="size-11" />
            <Select id="f5" value={c.icon} onChange={(e) => set({ icon: e.target.value })}>{ICON_NAMES.map((n) => <option key={n}>{n}</option>)}</Select>
          </div>
        </Field>
        {error && <Alert tone="red">{error}</Alert>}
        <Button full loading={busy} onClick={save}>Save</Button>
      </div>
    </Modal>
  );
}

function SettingsCard({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const [s, setS] = useState(settings);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const num = (v: string) => Number(v.replace(/\D/g, '')) || 0;
  // The radius takes decimals (e.g. 2.5 km), so it is edited as text.
  const [radius, setRadius] = useState(String(settings.search_radius_km));
  return (
    <Card className="h-fit space-y-3 p-5">
      <SectionTitle>Platform settings</SectionTitle>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Customer service fee %" htmlFor="f6"><Input id="f6" inputMode="numeric" value={s.customer_fee_percent} onChange={(e) => setS({ ...s, customer_fee_percent: num(e.target.value) })} /></Field>
        <Field label="Partner commission %" htmlFor="f11"><Input id="f11" inputMode="numeric" value={s.worker_commission_percent} onChange={(e) => setS({ ...s, worker_commission_percent: num(e.target.value) })} /></Field>
      </div>
      <p className="text-xs text-muted">On a ₹1,000 job the customer pays ₹{1000 + Math.ceil(10 * s.customer_fee_percent)} and the partner keeps ₹{1000 - Math.ceil(10 * s.worker_commission_percent)}.</p>
      <Field label="Partner cancellations allowed before they must complete a job" htmlFor="f12"><Input id="f12" inputMode="numeric" value={s.worker_cancel_limit} onChange={(e) => setS({ ...s, worker_cancel_limit: num(e.target.value) })} /></Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Free customer cancels" htmlFor="f13"><Input id="f13" inputMode="numeric" value={s.free_cancellations} onChange={(e) => setS({ ...s, free_cancellations: num(e.target.value) })} /></Field>
        <Field label="Within (days)" htmlFor="f14"><Input id="f14" inputMode="numeric" value={s.cancellation_window_days} onChange={(e) => setS({ ...s, cancellation_window_days: num(e.target.value) || 1 })} /></Field>
        <Field label="Charge after that ₹" htmlFor="f15"><Input id="f15" inputMode="numeric" value={s.cancellation_fee} onChange={(e) => setS({ ...s, cancellation_fee: num(e.target.value) })} /></Field>
      </div>
      <p className="text-xs text-muted">Set the charge to ₹0 to switch cancellation charges off.</p>
      <Field label="Lunch reminder time (full-day jobs)" htmlFor="f16"><Input id="f16" type="time" value={(s.lunch_time ?? '13:00').slice(0, 5)} onChange={(e) => setS({ ...s, lunch_time: e.target.value || '13:00' })} /></Field>
      <Field label="Worker response time (minutes)" htmlFor="f7"><Input id="f7" inputMode="numeric" value={s.request_timeout_minutes} onChange={(e) => setS({ ...s, request_timeout_minutes: num(e.target.value) })} /></Field>
      <Field label="Search radius (km)" htmlFor="f8"><Input id="f8" inputMode="decimal" value={radius} onChange={(e) => {
        const v = e.target.value.replace(/[^\d.]/g, '').replace(/^(\d*\.\d?).*$/, '$1');
        setRadius(v);
        setS({ ...s, search_radius_km: Number(v) || 0 });
      }} /></Field>
      {msg && <Alert tone={msg === 'Saved' ? 'green' : 'red'}>{msg}</Alert>}
      <Button full loading={busy} onClick={async () => {
        setBusy(true);
        const { error } = await supabase.from('app_settings').update({
          customer_fee_percent: s.customer_fee_percent, worker_commission_percent: s.worker_commission_percent,
          worker_cancel_limit: s.worker_cancel_limit, free_cancellations: s.free_cancellations,
          cancellation_fee: s.cancellation_fee, cancellation_window_days: s.cancellation_window_days,
          request_timeout_minutes: s.request_timeout_minutes, search_radius_km: s.search_radius_km, lunch_time: s.lunch_time,
        }).eq('id', 1);
        setBusy(false);
        setMsg(error ? error.message : 'Saved');
        if (!error) onSaved();
      }}>Save settings</Button>
    </Card>
  );
}
