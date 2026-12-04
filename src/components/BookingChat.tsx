'use client';

import { useEffect, useRef, useState } from 'react';
import { LockKeyhole, MessageSquare, SendHorizontal } from 'lucide-react';
import { useAuth } from '@/lib/auth';
import { timeOnly } from '@/lib/format';
import { useLoad, useRealtime } from '@/lib/hooks';
import { useI18n } from '@/lib/i18n';
import { rpc, supabase } from '@/lib/supabase';
import type { BookingMessage } from '@/lib/types';
import { Alert, Button, cx, Modal } from './ui';

/**
 * In-app chat between the customer and the partner on one booking. Phone numbers are never
 * shown to either side, and the server refuses messages that contain one.
 */
export function ChatButton({ bookingId, name, size = 'sm', full = false, label }: {
  bookingId: string; name: string | null | undefined; size?: 'sm' | 'md' | 'lg'; full?: boolean; label?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size={size} full={full} icon={<MessageSquare className="size-4" />} onClick={() => setOpen(true)}>
        {label ?? t('chat')}
      </Button>
      {open && <ChatDialog bookingId={bookingId} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}

function ChatDialog({ bookingId, name, onClose }: { bookingId: string; name: string | null | undefined; onClose: () => void }) {
  const { t } = useI18n();
  const { profile } = useAuth();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);

  const { data: messages, reload } = useLoad(async () => {
    const { data } = await supabase.from('booking_messages').select('*').eq('booking_id', bookingId).order('created_at');
    return (data ?? []) as BookingMessage[];
  }, [bookingId]);
  useRealtime('booking_messages', `booking_id=eq.${bookingId}`, reload);
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [messages?.length]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await rpc('send_booking_message', { p_booking: bookingId, p_body: text });
      setText('');
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={t('chat_with', { name: name ?? '' })}>
      <p className="mb-2 flex items-center gap-1.5 text-xs text-muted"><LockKeyhole className="size-3.5" />{t('chat_privacy')}</p>
      <div className="max-h-[45vh] min-h-32 space-y-2 overflow-y-auto rounded-xl bg-slate-50 p-3" aria-live="polite">
        {!messages?.length && <p className="py-6 text-center text-sm text-muted">{t('chat_empty')}</p>}
        {messages?.map((m) => {
          const mine = m.sender_id === profile?.id;
          return (
            <div key={m.id} className={cx('flex', mine ? 'justify-end' : 'justify-start')}>
              <div className={cx('max-w-[80%] rounded-2xl px-3 py-2 text-sm', mine ? 'bg-brand-500 text-white' : 'bg-white ring-1 ring-line')}>
                <p className="whitespace-pre-wrap break-words">{m.body}</p>
                <p className={cx('mt-0.5 text-[10px]', mine ? 'text-white/75' : 'text-muted')}>{timeOnly(m.created_at)}</p>
              </div>
            </div>
          );
        })}
        <div ref={end} />
      </div>
      {error && <Alert tone="red" className="mt-2">{error}</Alert>}
      <form onSubmit={send} className="mt-3 flex items-center gap-2">
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={500} placeholder={t('chat_placeholder')}
          aria-label={t('chat_placeholder')}
          className="min-h-11 flex-1 rounded-xl border border-line px-3 text-[15px] outline-none focus:border-brand-400" />
        <Button type="submit" loading={busy} disabled={!text.trim()} aria-label={t('send')} icon={<SendHorizontal className="size-4" />}>{t('send')}</Button>
      </form>
    </Modal>
  );
}
