'use client';

import { Minus, Plus, Weight } from 'lucide-react';
import { rupees } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { Field, Input } from './ui';

const QUICK = [1, 2, 5, 10, 15, 20];

/** Tonnes of goods to load or unload; per-tonne trades are priced on this, not on time. */
export function WeightInput({ value, onChange, rate }: { value: string; onChange: (v: string) => void; rate: number | null }) {
  const { t } = useI18n();
  const tonnes = parseTonnes(value);
  const step = (d: number) => onChange(String(Math.min(500, Math.max(1, Math.round((Number(value) || 0) + d)))));
  return (
    <Field label={<span className="flex items-center gap-1.5"><Weight className="size-4" />{t('weight_tonnes')}</span>} htmlFor="tonnes">
      <div className="flex items-center gap-2">
        <button type="button" aria-label={t('one_tonne_less')} onClick={() => step(-1)}
          className="flex size-11 shrink-0 items-center justify-center rounded-xl ring-1 ring-line"><Minus className="size-4" /></button>
        <Input id="tonnes" inputMode="decimal" placeholder="2" value={value} className="text-center text-lg font-bold"
          onChange={(e) => onChange(e.target.value.replace(/[^\d.]/g, '').replace(/^(\d*\.\d?).*$/, '$1'))} />
        <button type="button" aria-label={t('one_tonne_more')} onClick={() => step(1)}
          className="flex size-11 shrink-0 items-center justify-center rounded-xl ring-1 ring-line"><Plus className="size-4" /></button>
      </div>
      <div className="no-scrollbar mt-2 flex gap-2 overflow-x-auto">
        {QUICK.map((n) => (
          <button key={n} type="button" onClick={() => onChange(String(n))}
            className={`min-h-9 shrink-0 rounded-full px-3 text-sm font-semibold ring-1 ${Number(value) === n ? 'bg-brand-500 text-white ring-brand-500' : 'bg-white ring-line'}`}>
            {t('tonnes', { n })}
          </button>
        ))}
      </div>
      {/* One tap gives the full price: tonnes × rate per tonne. */}
      {rate != null && tonnes != null && (
        <p className="mt-2 rounded-xl bg-brand-50 px-3 py-2 text-sm font-bold text-brand-700">
          {t('tonnes', { n: tonnes })} × {rupees(rate)} = {rupees(Math.round(tonnes * rate))}
        </p>
      )}
      {rate != null && <p className="mt-1.5 text-xs text-muted">{t('tonne_price_hint', { rate: rupees(rate) })}</p>}
    </Field>
  );
}

/** Parsed tonnes, or null when empty/invalid (0.5 – 500, one decimal). */
export function parseTonnes(v: string): number | null {
  const n = Math.round(Number(v) * 10) / 10;
  return v && Number.isFinite(n) && n >= 0.5 && n <= 500 ? n : null;
}
