'use client';

import { useEffect } from 'react';
import { Bell, ClipboardList, House, UserRound } from 'lucide-react';
import { CustomerLocationSharer } from '@/components/CustomerLocationSharer';
import { MobileShell } from '@/components/MobileShell';
import { WorkReminders } from '@/components/WorkReminders';
import { useAuth } from '@/lib/auth';
import { useI18n } from '@/lib/i18n';
import { installAudioUnlock } from '@/lib/ringtone';

export default function CustomerLayout({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <MobileShell role="customer" overlay={<CustomerBackground />} nav={[
      { href: '/c', label: t('nav_home'), icon: House, exact: true },
      { href: '/c/bookings', label: t('nav_jobs'), icon: ClipboardList },
      { href: '/c/notifications', label: t('nav_messages'), icon: Bell, badge: true },
      { href: '/c/profile', label: t('nav_profile'), icon: UserRound },
    ]}>
      {children}
    </MobileShell>
  );
}

// Runs on every customer screen: shares location while a partner is on the way, and rings the
// lunch / end-of-work reminders.
function CustomerBackground() {
  const { profile } = useAuth();
  useEffect(() => installAudioUnlock(), []);
  if (!profile) return null;
  return (
    <>
      <CustomerLocationSharer userId={profile.id} />
      <WorkReminders userId={profile.id} role="customer" />
    </>
  );
}
