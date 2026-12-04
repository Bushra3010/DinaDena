'use client';

import { EyeOff, IdCard, LockKeyhole, MapPin, Phone } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { Card, SectionTitle } from './ui';

/** What each side can see about the other, and when. Mirrors the database rules. */
export function PrivacyCard({ role }: { role: 'worker' | 'customer' }) {
  const { t } = useI18n();
  const rows = [
    { icon: Phone, text: t('privacy_phone') },
    { icon: MapPin, text: role === 'worker' ? t('privacy_location_worker') : t('privacy_location_customer') },
    // Documents and going offline are partner matters; customers only see what applies to them.
    ...(role === 'worker' ? [{ icon: IdCard, text: t('privacy_documents') }, { icon: EyeOff, text: t('privacy_offline') }] : []),
  ];
  return (
    <Card className="p-4">
      <SectionTitle><span className="flex items-center gap-2"><LockKeyhole className="size-4" />{t('privacy')}</span></SectionTitle>
      <ul className="space-y-2.5 text-sm">
        {rows.map((r) => (
          <li key={r.text} className="flex items-start gap-2.5"><r.icon className="mt-0.5 size-4 shrink-0 text-brand-500" /><span className="text-muted">{r.text}</span></li>
        ))}
      </ul>
    </Card>
  );
}
