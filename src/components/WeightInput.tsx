'use client';

import { Weight } from 'lucide-react';
import { rupees } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { Field, Input } from './ui';

const QUICK = [1, 2, 5, 10];

/** Tonnes of goods to load or unload; per-tonne trades are priced on this, not on time. */
export function WeightInput({ value, onChange, rate }: { value: string; onChange: (v: string) => void; rate: number | null }) {
  const { t } = useI18n();
  return (
    <Field label={<span className="flex items-center gap-1.5"><Weight className="size-4" />{t('weight_tonnes')}</span>} htmlFor="tonnes">
      <Input id="tonnes" inputMode="decimal" placeholder="2" value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^\d.]/g, '').replace(/^(\d*\.\d?).*$/, '$1'))} />
      <div className="mt-2 flex gap-2">
        {QUICK.map((n) => (
          <button key={n} type="button" onClick={() => onChange(String(n))}
            className={`min-h-9 rounded-full px-3 text-sm font-semibold ring-1 ${Number(value) === n ? 'bg-brand-500 text-white ring-brand-500' : 'bg-white ring-line'}`}>
            {t('tonnes', { n })}
          </button>
        ))}
      </div>
      {rate != null && <p className="mt-1.5 text-xs text-muted">{t('tonne_price_hint', { rate: rupees(rate) })}</p>}
    </Field>
  );
}

/** Parsed tonnes, or null when empty/invalid (0.5 – 500, one decimal). */
export function parseTonnes(v: string): number | null {
  const n = Math.round(Number(v) * 10) / 10;
  return v && Number.isFinite(n) && n >= 0.5 && n <= 500 ? n : null;
}
