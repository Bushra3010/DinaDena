// TypeScript ports of the Postgres functions in supabase/migrations/0001_schema.sql,
// so the mock backend enforces the same rules (pricing, slots, OTP, payment, reviews).

import { labourFor } from '../demo-data';
import { distanceKm } from '../geo';
import { commit, nowIso, table, uuid, type Row } from './store';

type Args = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let changes: Map<string, Row[]> = new Map();
const touch = (t: string, r: Row) => {
  r.updated_at = nowIso();
  if (!changes.has(t)) changes.set(t, []);
  changes.get(t)!.push(r);
  return r;
};
const insert = (t: string, r: Row) => {
  const at = nowIso();
  const row = { id: uuid(), created_at: at, updated_at: at, ...r };
  table(t).push(row);
  return touch(t, row);
};
const fail = (msg: string): never => {
  throw new Error(msg);
};

const settings = () => table('app_settings')[0]!;
const profile = (id: string) => table('profiles').find((p) => p.id === id);
const worker = (id: string) => table('worker_profiles').find((w) => w.user_id === id);
const workerPrivate = (id: string) => table('worker_private').find((w) => w.user_id === id);
const category = (id: string) => table('categories').find((c) => c.id === id);
const jobById = (id: string) => table('jobs').find((j) => j.id === id);
const bookingById = (id: string) => table('bookings').find((b) => b.id === id);
const isAdmin = (uid: string | null) => !!uid && profile(uid)?.role === 'admin';
const isVerifiedWorker = (uid: string | null) => !!uid && !!worker(uid)?.verified;
const nextCode = () => 'QK' + (Math.max(100, ...table('jobs').map((j) => Number(String(j.code).slice(2)) || 0)) + 1);
const round1 = (n: number) => Math.round(n * 10) / 10;
const ACTIVE = ['accepted', 'on_the_way', 'in_progress', 'completed'];

// Percentage fees, as customer_fee() / worker_commission() in the database.
const customerFee = (amount: number) => Math.ceil((Math.max(amount, 0) * Number(settings().customer_fee_percent ?? 10)) / 100);
const workerCommission = (amount: number) => Math.ceil((Math.max(amount, 0) * Number(settings().worker_commission_percent ?? 5)) / 100);
const daysAgoIso = (d: number) => new Date(Date.now() - d * 86400_000).toISOString();

function cancellationDues(customer: string) {
  const sum = table('wallet_ledger').filter((l) => l.user_id === customer && ['cancellation_fee', 'cancellation_fee_paid'].includes(l.reason))
    .reduce((a, l) => a + l.amount, 0);
  return Math.max(0, -sum);
}
function recentCustomerCancels(customer: string) {
  const since = daysAgoIso(settings().cancellation_window_days ?? 30);
  return table('jobs').filter((j) => j.customer_id === customer && j.cancelled_by === 'customer' && j.updated_at > since).length;
}
function workerCancelStatus(uid: string) {
  const lastDone = table('bookings').filter((b) => b.worker_id === uid && b.status === 'completed' && b.check_out_at)
    .map((b) => b.check_out_at as string).sort().at(-1) ?? '';
  const used = table('bookings').filter((b) => b.worker_id === uid && b.cancelled_by === 'worker' && b.cancelled_at > lastDone).length;
  return { used, limit: settings().worker_cancel_limit ?? 2 };
}

// billed_amount(): booked time plus worked overtime up to what was approved; per-tonne jobs are fixed.
function billedAmount(b: Row) {
  const j = jobById(b.job_id)!;
  if (j.weight_tonnes != null || !b.check_in_at) return b.amount as number;
  const worked = Math.ceil((Date.now() - new Date(b.check_in_at).getTime()) / 60_000);
  const billed = Math.max(j.duration_minutes, Math.min(worked, j.duration_minutes + b.extra_minutes_approved));
  return labourAmount(j.category_id, j.job_type === 'daily' ? b.worker_id : null, billed);
}

function notify(user: string, title: string, body: string | null, link: string | null) {
  insert('notifications', { user_id: user, title, body, link, read: false, device_token: null });
}

function labourAmount(catId: string, workerId: string | null, minutes: number) {
  const c = category(catId) ?? fail('unknown category');
  if (minutes >= 480) return (worker(workerId ?? '')?.daily_rate ?? c.daily_rate) * Math.ceil(minutes / 480);
  return Math.ceil((c.hourly_rate * minutes) / 60);
}

// job_labour(): per-tonne trades split the tonnage price between workers.
function jobLabour(catId: string, workerId: string | null, minutes: number, tonnes: number | null | undefined, workers: number) {
  const c = category(catId) ?? fail('unknown category');
  return labourFor(c as Parameters<typeof labourFor>[0], minutes, tonnes ?? null, workers, worker(workerId ?? '')?.daily_rate);
}

function card(w: Row, lat: number, lng: number, catId?: string) {
  const p = profile(w.user_id)!;
  const pr = workerPrivate(w.user_id);
  const c = category(catId ?? w.category_ids[0]);
  return {
    user_id: w.user_id, full_name: p.full_name, avatar_url: p.avatar_url, category_ids: w.category_ids, bio: w.bio,
    experience_years: w.experience_years, home_area: w.home_area, available: w.available, rating_avg: w.rating_avg,
    rating_count: w.rating_count, jobs_completed: w.jobs_completed, daily_rate: w.daily_rate ?? c?.daily_rate ?? 0,
    distance_km: pr?.home_lat != null ? round1(distanceKm({ lat, lng }, { lat: pr.home_lat, lng: pr.home_lng })) : 999,
    age: w.age ?? null,
  };
}

function expireStale() {
  const now = nowIso();
  let n = 0;
  for (const b of table('bookings')) {
    if (b.status === 'requested' && b.expires_at && b.expires_at < now) {
      Object.assign(b, { status: 'expired', responded_at: now });
      touch('bookings', b);
      n++;
    }
  }
  for (const j of table('jobs')) {
    if (j.job_type === 'daily' && j.status === 'booked' &&
        !table('bookings').some((b) => b.job_id === j.id && !['rejected', 'expired', 'cancelled'].includes(b.status))) {
      Object.assign(j, { status: 'cancelled', cancelled_by: 'system' });
      touch('jobs', j);
    }
  }
  return n;
}

const fns: Record<string, (a: Args, uid: string | null) => unknown> = {
  expire_stale_requests: () => expireStale(),

  search_workers: (a) => {
    const c = category(a.p_category);
    return table('worker_profiles')
      .filter((w) => w.verified && w.category_ids.includes(a.p_category) && (!a.p_available_only || w.available)
        && w.rating_avg >= (a.p_min_rating ?? 0))
      .map((w) => ({ ...card(w, a.p_lat, a.p_lng, a.p_category), daily_rate: w.daily_rate ?? c?.daily_rate }))
      .filter((w) => w.distance_km <= (a.p_radius_km ?? 2.5) && (a.p_max_rate == null || w.daily_rate <= a.p_max_rate))
      .sort((x, y) => Number(y.available) - Number(x.available) || x.distance_km - y.distance_km || y.rating_avg - x.rating_avg);
  },

  available_workers_nearby: (a, uid) =>
    table('worker_profiles')
      .filter((w) => w.verified && w.available && w.user_id !== uid)
      .map((w) => card(w, a.p_lat, a.p_lng))
      .filter((w) => w.distance_km <= (a.p_radius_km ?? 2.5))
      .sort((x, y) => x.distance_km - y.distance_km || y.rating_avg - x.rating_avg)
      .slice(0, 20),

  get_worker_payment_info: (a, uid) =>
    table('bookings')
      .filter((b) => b.job_id === a.p_job && b.customer_id === uid && b.status === 'completed')
      .map((b) => {
        const pr = workerPrivate(b.worker_id);
        return {
          booking_id: b.id, worker_id: b.worker_id, full_name: profile(b.worker_id)?.full_name ?? null,
          upi_id: pr?.upi_id ?? null, upi_qr_url: pr?.upi_qr_url ?? null, accepts_cash: pr?.accepts_cash ?? true,
        };
      }),

  get_worker_card: (a) => {
    const w = worker(a.p_worker);
    return w?.verified ? [card(w, a.p_lat, a.p_lng)] : [];
  },

  price_quote: (a) => {
    const rate = jobLabour(a.p_category, a.p_worker ?? null, a.p_minutes, a.p_tonnes, a.p_workers);
    const fee = customerFee(rate);
    return {
      rate_per_worker: rate, platform_fee: fee, labour_total: rate * a.p_workers, fee_total: fee * a.p_workers,
      total: (rate + fee) * a.p_workers, worker_commission: workerCommission(rate),
    };
  },

  create_quick_job: (a, uid) => {
    if (!uid) fail('not signed in');
    const c = category(a.p_category);
    if (!c?.active) fail('unknown category');
    const s = settings();
        const job = insert('jobs', {
      code: nextCode(), customer_id: uid, category_id: a.p_category, job_type: 'quick', title: (a.p_title || '').trim() || c!.name_en,
      description: a.p_description, address: a.p_address, area: a.p_area, lat: a.p_lat, lng: a.p_lng,
      start_at: a.p_start_at ?? nowIso(), duration_minutes: a.p_duration_minutes, workers_needed: a.p_workers,
      rate_per_worker: jobLabour(a.p_category, null, a.p_duration_minutes, a.p_weight_tonnes, a.p_workers),
      platform_fee: customerFee(jobLabour(a.p_category, null, a.p_duration_minutes, a.p_weight_tonnes, a.p_workers)),
      photo_url: a.p_photo_url ?? null, status: 'open', cancelled_by: null,
      weight_tonnes: c!.price_unit === 'tonne' ? a.p_weight_tonnes : null,
    });
    for (const w of table('worker_profiles')) {
      const pr = workerPrivate(w.user_id);
      if (w.verified && w.available && w.category_ids.includes(a.p_category) && pr?.home_lat != null &&
          distanceKm({ lat: a.p_lat, lng: a.p_lng }, { lat: pr.home_lat, lng: pr.home_lng }) <= s.search_radius_km) {
        notify(w.user_id, 'New quick job nearby', `${c!.name_en} · ${a.p_area ?? a.p_address}`, `/w/jobs/${job.id}`);
      }
    }
    return job.id;
  },

  book_worker: (a, uid) => {
    if (!uid) fail('not signed in');
    if (a.p_worker === uid) fail('cannot book yourself');
    const c = category(a.p_category);
    if (!c?.active) fail('unknown category');
    const w = worker(a.p_worker);
    if (!w?.verified || !w.category_ids.includes(a.p_category)) fail('partner not available for this category');
    if (!w!.available) fail('partner is offline right now');
    const s = settings();
    const amount = jobLabour(a.p_category, a.p_worker, a.p_duration_minutes, a.p_weight_tonnes, 1);
    const job = insert('jobs', {
      code: nextCode(), customer_id: uid, category_id: a.p_category,
      job_type: 'daily', title: c!.name_en, description: a.p_description, address: a.p_address, area: a.p_area, lat: a.p_lat,
      lng: a.p_lng, start_at: a.p_start_at ?? nowIso(), duration_minutes: a.p_duration_minutes, workers_needed: 1,
      rate_per_worker: amount, platform_fee: customerFee(amount), photo_url: null, status: 'booked', cancelled_by: null,
      weight_tonnes: c!.price_unit === 'tonne' ? a.p_weight_tonnes : null,
    });
    const b = insert('bookings', {
      job_id: job.id, customer_id: uid, worker_id: a.p_worker, status: 'requested', amount, platform_fee: customerFee(amount),
      worker_commission: workerCommission(amount), cancelled_by: null,
      expires_at: new Date(Date.now() + s.request_timeout_minutes * 60_000).toISOString(), responded_at: null, on_the_way_at: null,
      check_in_at: null, check_out_at: null, paid_at: null, cancelled_at: null, extra_minutes_requested: 0, extra_minutes_approved: 0,
    });
    notify(a.p_worker, 'New booking request', `${c!.name_en} · ${a.p_area ?? a.p_address}`, `/w/bookings/${b.id}`);
    return job.id;
  },

  cancel_job: (a, uid) => {
    const j = jobById(a.p_job);
    if (!j || j.customer_id !== uid) fail('not your job');
    if (j!.status === 'cancelled') fail('job is already cancelled');
    const bs = table('bookings').filter((b) => b.job_id === a.p_job);
    if (bs.some((b) => ['on_the_way', 'in_progress', 'completed'].includes(b.status))) fail('job already started');
    const s = settings();
    let charge = 0;
    if (recentCustomerCancels(uid!) >= (s.free_cancellations ?? 2) && (s.cancellation_fee ?? 0) > 0) {
      charge = s.cancellation_fee;
      insert('wallet_ledger', { user_id: uid, amount: -charge, reason: 'cancellation_fee', booking_id: null });
    }
    for (const b of bs.filter((x) => ['requested', 'accepted'].includes(x.status))) {
      Object.assign(b, { status: 'cancelled', cancelled_at: nowIso(), cancelled_by: 'customer' });
      touch('bookings', b);
      notify(b.worker_id, 'Job cancelled', 'The customer cancelled this job', `/w/bookings/${b.id}`);
    }
    Object.assign(j!, { status: 'cancelled', cancelled_by: 'customer' });
    touch('jobs', j!);
    return { charge };
  },

  my_cancellation_status: (_a, uid) => {
    const s = settings();
    return {
      free_left: Math.max(0, (s.free_cancellations ?? 2) - recentCustomerCancels(uid ?? '')),
      fee: s.cancellation_fee ?? 50, window_days: s.cancellation_window_days ?? 30, dues: cancellationDues(uid ?? ''),
    };
  },

  worker_cancel_status: (_a, uid) => workerCancelStatus(uid ?? ''),

  worker_cancel_booking: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || b.worker_id !== uid) fail('not your booking');
    if (!['accepted', 'on_the_way'].includes(b!.status)) fail('this job can no longer be cancelled');
    const st = workerCancelStatus(uid!);
    if (st.used >= st.limit) fail(`you have used your ${st.limit} cancellations: complete this job to cancel again`);
    Object.assign(b!, { status: 'cancelled', cancelled_at: nowIso(), cancelled_by: 'worker' });
    touch('bookings', b!);
    const j = jobById(b!.job_id)!;
    if (j.job_type === 'daily') {
      Object.assign(j, { status: 'cancelled', cancelled_by: 'system' });
      notify(b!.customer_id, 'Partner cancelled', 'Your partner cancelled. Please book another partner.', `/c/jobs/${j.id}`);
    } else {
      if (j.status === 'booked') j.status = 'open';
      notify(b!.customer_id, 'Partner cancelled', 'We are finding another partner for your job.', `/c/jobs/${j.id}`);
    }
    touch('jobs', j);
    return null;
  },

  send_booking_message: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || (b.customer_id !== uid && b.worker_id !== uid)) fail('not your booking');
    if (!['requested', 'accepted', 'on_the_way', 'in_progress'].includes(b!.status)) fail('chat is closed for this booking');
    const body = String(a.p_body ?? '').trim();
    if (!body) fail('message is empty');
    if (body.length > 500) fail('message is too long');
    if (/([0-9][ ().-]*){10}/.test(body)) fail('phone numbers cannot be shared in chat');
    return insert('booking_messages', { booking_id: b!.id, sender_id: uid, body }).id;
  },

  issue_attendance_otp: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || b.customer_id !== uid) fail('not your booking');
    const kind = ['accepted', 'on_the_way'].includes(b!.status) ? 'in' : b!.status === 'in_progress' ? 'out' : fail(`no attendance step for status ${b!.status}`);
    const otp = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    const otps = table('booking_otps');
    const existing = otps.find((o) => o.booking_id === a.p_booking);
    const row = { booking_id: a.p_booking, kind, otp, attempts: 0, locked_until: null };
    if (existing) Object.assign(existing, row);
    else otps.push({ ...row, created_at: nowIso() });
    touch('booking_otps', existing ?? otps.at(-1)!);
    return { otp, kind };
  },

  respond_extra_time: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || b.customer_id !== uid) fail('not your booking');
    if (b!.extra_minutes_requested <= 0) fail('no pending request');
    if (a.p_approve) b!.extra_minutes_approved += b!.extra_minutes_requested;
    b!.extra_minutes_requested = 0;
    touch('bookings', b!);
    notify(b!.worker_id, a.p_approve ? 'Extra time approved' : 'Extra time declined', null, `/w/bookings/${b!.id}`);
    return null;
  },

  mock_pay_job: (a, uid) => {
    const method: string = a.p_method ?? 'upi';
    if (!['upi', 'worker_upi', 'cash'].includes(method)) fail('unknown payment method');
    const direct = method !== 'upi';
    const j = jobById(a.p_job);
    if (!j || j.customer_id !== uid) fail('not your job');
    const ref = (direct ? `${method}_` : 'pay_mock_') + uuid().replace(/-/g, '').slice(0, 14);
    const order = 'order_mock_' + uuid().replace(/-/g, '').slice(0, 14);
    const due = table('bookings').filter((b) => b.job_id === a.p_job && b.status === 'completed' && !b.paid_at)
      .sort((x, y) => (x.created_at < y.created_at ? -1 : 1));
    if (!due.length) fail('nothing to pay');
    // Unpaid cancellation charges ride on the first booking's payment.
    const dues = cancellationDues(uid!);
    let total = 0;
    for (const [i, b] of due.entries()) {
      const extra = i === 0 ? dues : 0;
      const commission = b.worker_commission ?? 0;
      total += b.amount + b.platform_fee + extra;
      insert('payments', {
        job_id: j!.id, booking_id: b.id, customer_id: uid, gateway: direct ? 'direct' : 'mock', gateway_order_id: order,
        gateway_payment_id: a.p_success ? ref : null, method, amount: b.amount + b.platform_fee + extra,
        status: a.p_success ? 'success' : 'failed',
      });
      if (a.p_success) {
        b.paid_at = nowIso();
        touch('bookings', b);
        if (direct) {
          insert('wallet_ledger', { user_id: b.worker_id, amount: b.amount + b.platform_fee + extra, reason: 'direct_payment', booking_id: b.id });
          insert('wallet_ledger', { user_id: b.worker_id, amount: -(b.platform_fee + commission + extra), reason: 'platform_fee_due', booking_id: b.id });
          notify(b.worker_id, method === 'cash' ? 'Paid in cash' : 'Paid to your UPI',
            `₹${b.amount + b.platform_fee + extra} · ${j!.code} · due to Kamvale ₹${b.platform_fee + commission + extra}`, '/w/earnings');
        } else {
          insert('wallet_ledger', { user_id: b.worker_id, amount: b.amount, reason: 'job_payment', booking_id: b.id });
          insert('wallet_ledger', { user_id: b.worker_id, amount: -commission, reason: 'commission', booking_id: b.id });
          notify(b.worker_id, 'Payment received', `₹${b.amount - commission} · ${j!.code}`, '/w/earnings');
        }
      }
    }
    if (a.p_success && dues > 0) insert('wallet_ledger', { user_id: uid, amount: dues, reason: 'cancellation_fee_paid', booking_id: null });
    if (a.p_success && !table('bookings').some((b) => b.job_id === j!.id && !['completed', 'rejected', 'expired', 'cancelled'].includes(b.status))) {
      j!.status = 'completed';
      touch('jobs', j!);
    }
    return { success: !!a.p_success, amount: total, payment_ref: ref, order_id: order, paid_at: nowIso(), method, cancellation_charges: dues };
  },

  submit_review: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || (b.customer_id !== uid && b.worker_id !== uid)) fail('not your booking');
    if (b!.status !== 'completed') fail('booking not completed');
    if (table('reviews').some((r) => r.booking_id === b!.id && r.from_user === uid)) fail('You already reviewed this booking');
    const to = b!.customer_id === uid ? b!.worker_id : b!.customer_id;
    insert('reviews', { booking_id: b!.id, from_user: uid, to_user: to, rating: a.p_rating, comment: (a.p_comment || '').trim() || null });
    const w = worker(to);
    if (w) {
      // Seeded workers carry historic ratings; fold the new one into the running average.
      w.rating_avg = round1((w.rating_avg * w.rating_count + a.p_rating) / (w.rating_count + 1));
      w.rating_count += 1;
      touch('worker_profiles', w);
    }
    return null;
  },


  nearby_open_jobs: (a, uid) => {
    const w = uid ? worker(uid) : undefined;
    const pr = uid ? workerPrivate(uid) : undefined;
    if (!w?.verified || !w.available || pr?.home_lat == null) return [];
    return table('jobs')
      .filter((j) => j.status === 'open' && j.job_type === 'quick' && w.category_ids.includes(j.category_id) && j.customer_id !== uid
        && !table('bookings').some((b) => b.job_id === j.id && b.worker_id === uid))
      .map((j) => ({
        ...j,
        slots_filled: table('bookings').filter((b) => b.job_id === j.id && ACTIVE.includes(b.status)).length,
        customer_name: profile(j.customer_id)?.full_name ?? null,
        distance_km: round1(distanceKm({ lat: pr.home_lat, lng: pr.home_lng }, j as { lat: number; lng: number })),
      }))
      .filter((j) => j.distance_km <= (a.p_radius_km ?? 2.5))
      .sort((x, y) => x.distance_km - y.distance_km);
  },

  accept_job: (a, uid) => {
    if (!isVerifiedWorker(uid)) fail('partner not verified');
    if (!worker(uid!)!.available) fail('turn on "Available for work" to take jobs');
    const j = jobById(a.p_job);
    if (!j || j.status !== 'open') fail('job is no longer open');
    if (j!.customer_id === uid) fail('cannot accept your own job');
    if (!worker(uid!)!.category_ids.includes(j!.category_id)) fail('job is not in your skills');
    if (table('bookings').some((b) => b.job_id === j!.id && b.worker_id === uid)) fail('you already took or cancelled this job');
    const filled = table('bookings').filter((b) => b.job_id === j!.id && ACTIVE.includes(b.status)).length;
    if (filled >= j!.workers_needed) fail('all slots are filled');
    const b = insert('bookings', {
      job_id: j!.id, customer_id: j!.customer_id, worker_id: uid, status: 'accepted', amount: j!.rate_per_worker,
      platform_fee: j!.platform_fee, worker_commission: workerCommission(j!.rate_per_worker), cancelled_by: null, expires_at: null, responded_at: nowIso(), on_the_way_at: null, check_in_at: null,
      check_out_at: null, paid_at: null, cancelled_at: null, extra_minutes_requested: 0, extra_minutes_approved: 0,
    });
    if (filled + 1 >= j!.workers_needed) {
      j!.status = 'booked';
      touch('jobs', j!);
    }
    notify(j!.customer_id, 'Partner accepted your job', `${filled + 1} of ${j!.workers_needed} partners confirmed`, `/c/jobs/${j!.id}`);
    return b.id;
  },

  respond_booking: (a, uid) => {
    expireStale();
    const b = bookingById(a.p_booking);
    if (!b || b.worker_id !== uid) fail('not your booking');
    if (b!.status !== 'requested') fail(`request is ${b!.status}`);
    Object.assign(b!, { status: a.p_accept ? 'accepted' : 'rejected', responded_at: nowIso() });
    touch('bookings', b!);
    if (!a.p_accept) {
      const j = jobById(b!.job_id);
      if (j?.job_type === 'daily') {
        Object.assign(j, { status: 'cancelled', cancelled_by: 'system' });
        touch('jobs', j);
      }
    }
    notify(b!.customer_id, a.p_accept ? 'Booking accepted' : 'Booking declined', null, `/c/jobs/${b!.job_id}`);
    return null;
  },

  start_trip: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || b.worker_id !== uid) fail('not your booking');
    if (b!.status !== 'accepted') fail(`booking is ${b!.status}`);
    Object.assign(b!, { status: 'on_the_way', on_the_way_at: nowIso() });
    touch('bookings', b!);
    notify(b!.customer_id, 'Partner is on the way', null, `/c/jobs/${b!.job_id}`);
    return null;
  },

  verify_attendance_otp: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || b.worker_id !== uid) fail('not your booking');
    const o = table('booking_otps').find((x) => x.booking_id === a.p_booking);
    if (!o) return { ok: false, error: 'otp_not_issued' };
    // Ending work needs the payment method first, so a missing choice never costs an OTP try.
    if (o.kind === 'out' && !['cash', 'worker_upi'].includes(a.p_payment_method)) return { ok: false, error: 'payment_required' };
    if (o.locked_until && o.locked_until > nowIso()) return { ok: false, error: 'locked', locked_until: o.locked_until };
    if (o.otp !== a.p_otp) {
      o.attempts += 1;
      if (o.attempts >= 3) o.locked_until = new Date(Date.now() + 15 * 60_000).toISOString();
      touch('booking_otps', o);
      return { ok: false, error: 'wrong_otp', attempts_left: Math.max(0, 3 - o.attempts) };
    }
    const j = jobById(b!.job_id)!;
    if (o.kind === 'in') {
      if (!['accepted', 'on_the_way'].includes(b!.status)) return { ok: false, error: 'bad_status' };
      insert('attendance_logs', { booking_id: b!.id, kind: 'in', at: nowIso(), lat: a.p_lat ?? null, lng: a.p_lng ?? null });
      Object.assign(b!, { status: 'in_progress', check_in_at: nowIso() });
      if (['open', 'booked'].includes(j.status)) {
        j.status = 'in_progress';
        touch('jobs', j);
      }
      notify(b!.customer_id, 'Work started', 'Check-in confirmed with OTP', `/c/jobs/${j.id}`);
    } else {
      if (b!.status !== 'in_progress') return { ok: false, error: 'bad_status' };
      insert('attendance_logs', { booking_id: b!.id, kind: 'out', at: nowIso(), lat: a.p_lat ?? null, lng: a.p_lng ?? null });
      const amount = billedAmount(b!);
      const fee = customerFee(amount);
      const commission = workerCommission(amount);
      const dues = cancellationDues(b!.customer_id);
      const total = amount + fee + dues;
      const method = a.p_payment_method as string;
      const tag = uuid().replace(/-/g, '').slice(0, 14);
      Object.assign(b!, {
        status: 'completed', check_out_at: nowIso(), paid_at: nowIso(), amount, platform_fee: fee,
        worker_commission: commission, extra_minutes_requested: 0,
      });
      const w = worker(b!.worker_id);
      if (w) {
        w.jobs_completed += 1;
        touch('worker_profiles', w);
      }
      // The partner received the money: record it, credit what they collected, debit what they owe.
      insert('payments', {
        job_id: j.id, booking_id: b!.id, customer_id: b!.customer_id, gateway: 'direct', gateway_order_id: `order_${tag}`,
        gateway_payment_id: `${method}_${tag}`, method, amount: total, status: 'success',
      });
      insert('wallet_ledger', { user_id: b!.worker_id, amount: total, reason: 'direct_payment', booking_id: b!.id });
      insert('wallet_ledger', { user_id: b!.worker_id, amount: -(fee + commission + dues), reason: 'platform_fee_due', booking_id: b!.id });
      if (dues > 0) insert('wallet_ledger', { user_id: b!.customer_id, amount: dues, reason: 'cancellation_fee_paid', booking_id: null });
      if (!table('bookings').some((x) => x.job_id === j.id && ['requested', 'accepted', 'on_the_way', 'in_progress'].includes(x.status))) {
        j.status = 'completed';
        touch('jobs', j);
      }
      notify(b!.customer_id, 'Work completed',
        `${profile(b!.worker_id)?.full_name ?? 'Partner'} received ₹${total} ${method === 'cash' ? 'in cash' : 'by UPI'}`, `/c/jobs/${j.id}`);
      touch('bookings', b!);
      table('booking_otps').splice(table('booking_otps').indexOf(o), 1);
      return { ok: true, kind: 'out', amount: total, method };
    }
    touch('bookings', b!);
    table('booking_otps').splice(table('booking_otps').indexOf(o), 1);
    return { ok: true, kind: o.kind };
  },

  checkout_preview: (a, uid) => {
    const b = bookingById(a.p_booking);
    if (!b || b.worker_id !== uid) fail('not your booking');
    const amount = billedAmount(b!);
    const dues = cancellationDues(b!.customer_id);
    return {
      labour: amount, service_fee: customerFee(amount), cancellation_charges: dues,
      collect: amount + customerFee(amount) + dues, commission: workerCommission(amount), take_home: amount - workerCommission(amount),
    };
  },

  log_work_reminder: (a, uid) => {
    if (!['lunch', 'end'].includes(a.p_kind)) fail('unknown reminder');
    const b = bookingById(a.p_booking);
    if (!b || (b.customer_id !== uid && b.worker_id !== uid)) fail('not your booking');
    if (b!.status !== 'in_progress') return false;
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (table('work_reminders').some((r) => r.booking_id === b!.id && r.kind === a.p_kind && r.day === day)) return false;
    table('work_reminders').push({ booking_id: b!.id, kind: a.p_kind, day, created_at: nowIso() });
    touch('work_reminders', table('work_reminders').at(-1)!);
    const title = a.p_kind === 'lunch' ? 'Lunch time in 5 minutes' : 'Work ends in 5 minutes';
    notify(b!.customer_id, title, null, `/c/jobs/${b!.job_id}`);
    notify(b!.worker_id, title, null, `/w/bookings/${b!.id}`);
    return true;
  },

  request_extra_time: (a, uid) => {
    if (a.p_minutes < 15 || a.p_minutes > 240) fail('invalid minutes');
    const b = bookingById(a.p_booking);
    if (!b || b.worker_id !== uid) fail('not your booking');
    if (b!.status !== 'in_progress') fail('work not in progress');
    if (jobById(b!.job_id)?.weight_tonnes != null) fail('this job is priced by weight, not time');
    b!.extra_minutes_requested = a.p_minutes;
    touch('bookings', b!);
    notify(b!.customer_id, 'Extra time requested', `+${a.p_minutes} min`, `/c/jobs/${b!.job_id}`);
    return null;
  },

  admin_set_worker_status: (a, uid) => {
    if (!isAdmin(uid)) fail('admin only');
    const w = worker(a.p_worker) ?? fail('worker not found');
    Object.assign(w, {
      status: a.p_status, verified: a.p_status === 'approved',
      rejection_reason: ['rejected', 'suspended'].includes(a.p_status) ? a.p_reason : null,
      available: a.p_status === 'approved' ? w.available : false,
    });
    touch('worker_profiles', w);
    const title = { approved: 'Profile verified', rejected: 'Verification rejected', suspended: 'Account suspended' }[a.p_status as string] ?? 'Profile under review';
    notify(a.p_worker, title, a.p_reason ?? null, '/w');
    return null;
  },

  // Demo-only shortcut so one person can test the worker app without switching to admin.
  demo_self_approve: (_a, uid) => {
    const w = worker(uid ?? '') ?? fail('not a worker');
    Object.assign(w, { status: 'approved', verified: true, available: true, rejection_reason: null });
    touch('worker_profiles', w);
    notify(w.user_id, 'Profile verified', 'Approved via demo shortcut', '/w');
    return null;
  },

  admin_refund_booking: (a, uid) => {
    if (!isAdmin(uid)) fail('admin only');
    const p = table('payments').filter((x) => x.booking_id === a.p_booking && x.status === 'success').at(-1) ?? fail('no successful payment');
    p.status = 'refunded';
    touch('payments', p);
    const b = bookingById(a.p_booking)!;
    insert('wallet_ledger', { user_id: b.worker_id, amount: -b.amount, reason: 'refund_reversal', booking_id: b.id });
    notify(p.customer_id, 'Refund issued', `₹${p.amount}`, null);
    return null;
  },

  admin_dashboard_stats: (_a, uid) => {
    if (!isAdmin(uid)) fail('admin only');
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const today = start.toISOString();
    const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
    const bookings = table('bookings');
    const pays = table('payments').filter((p) => p.status === 'success');
    const closed = bookings.filter((b) => !['requested', 'accepted', 'on_the_way', 'in_progress'].includes(b.status));
    const daily = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start.getTime() - (6 - i) * 86400_000);
      const from = d.toISOString();
      const to = new Date(d.getTime() + 86400_000).toISOString();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return {
        day,
        jobs: table('jobs').filter((j) => j.created_at >= from && j.created_at < to).length,
        completed: bookings.filter((b) => b.status === 'completed' && b.check_out_at >= from && b.check_out_at < to).length,
      };
    });
    return {
      bookings_today: bookings.filter((b) => b.created_at >= today).length,
      jobs_today: table('jobs').filter((j) => j.created_at >= today).length,
      active_jobs: bookings.filter((b) => ['accepted', 'on_the_way', 'in_progress'].includes(b.status)).length,
      open_requests: table('jobs').filter((j) => j.status === 'open').length,
      revenue_today: pays.filter((p) => p.created_at >= today).reduce((s, p) => s + p.amount, 0),
      revenue_total: pays.reduce((s, p) => s + p.amount, 0),
      platform_fees_total: bookings.filter((b) => b.paid_at).reduce((s, b) => s + b.platform_fee + (b.worker_commission ?? 0), 0),
      new_workers: table('worker_profiles').filter((w) => w.created_at >= weekAgo).length,
      pending_workers: table('worker_profiles').filter((w) => w.status === 'pending').length,
      workers_online: table('worker_profiles').filter((w) => w.available && w.verified).length,
      customers: table('profiles').filter((p) => p.role === 'customer').length,
      open_complaints: table('complaints').filter((c) => ['open', 'in_review'].includes(c.status)).length,
      completion_rate: closed.length ? Math.round((100 * closed.filter((b) => b.status === 'completed').length) / closed.length) : 0,
      daily,
    };
  },
};

export function runRpc(fn: string, args: Args, uid: string | null) {
  const impl = fns[fn] ?? fail(`unknown function ${fn}`);
  changes = new Map();
  try {
    const result = impl(args, uid);
    return result;
  } finally {
    // Like a transaction that already applied: announce whatever changed (errors change nothing
    // except wrong-OTP counters, which are written before returning).
    commit([...changes.entries()].map(([t, rows]) => ({ table: t, rows })));
  }
}
