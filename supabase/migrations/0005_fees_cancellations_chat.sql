-- Client feedback, December 2026 (second list):
--  * Fees are percentages: the customer pays a 10% Kamvale service fee on top of the labour,
--    and the partner (worker) pays a 5% commission out of their earnings.
--  * A partner may cancel 2 accepted jobs; after that the next job they accept must be
--    completed. Completing a job resets the count.
--  * A customer who keeps cancelling pays a charge (₹50 after 2 free cancellations in 30 days),
--    added to their next payment. Admin can change or switch it off (fee 0).
--  * Phone numbers are never shown to either side. They talk through in-app chat instead,
--    which refuses messages that contain a phone number.

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column customer_fee_percent numeric(4, 1) not null default 10 check (customer_fee_percent between 0 and 50),
  add column worker_commission_percent numeric(4, 1) not null default 5 check (worker_commission_percent between 0 and 50),
  add column worker_cancel_limit integer not null default 2 check (worker_cancel_limit between 0 and 20),
  add column free_cancellations integer not null default 2 check (free_cancellations between 0 and 20),
  add column cancellation_fee integer not null default 50 check (cancellation_fee between 0 and 5000),
  add column cancellation_window_days integer not null default 30 check (cancellation_window_days between 1 and 365);

-- Fee helpers. Both round up to whole rupees.
create or replace function public.customer_fee(p_amount integer) returns integer
language sql stable security definer set search_path = public as $$
  select ceil(greatest(p_amount, 0) * customer_fee_percent / 100.0)::int from public.app_settings where id = 1
$$;

create or replace function public.worker_commission(p_amount integer) returns integer
language sql stable security definer set search_path = public as $$
  select ceil(greatest(p_amount, 0) * worker_commission_percent / 100.0)::int from public.app_settings where id = 1
$$;

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
-- What Kamvale keeps from the partner's labour on this booking.
alter table public.bookings add column worker_commission integer not null default 0;
-- Who cancelled: the customer, the partner, or the system (expired / declined request).
alter table public.bookings add column cancelled_by text check (cancelled_by in ('customer', 'worker', 'system'));
alter table public.jobs add column cancelled_by text check (cancelled_by in ('customer', 'system'));

-- ---------------------------------------------------------------------------
-- Pricing with percentage fees
-- ---------------------------------------------------------------------------
create or replace function public.price_quote(p_category uuid, p_minutes integer, p_workers integer,
                                              p_worker uuid default null, p_tonnes numeric default null)
returns json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'rate_per_worker', r.rate,
    'platform_fee', public.customer_fee(r.rate),
    'labour_total', r.rate * p_workers,
    'fee_total', public.customer_fee(r.rate) * p_workers,
    'total', (r.rate + public.customer_fee(r.rate)) * p_workers,
    'worker_commission', public.worker_commission(r.rate))
  from (select public.job_labour(p_category, p_worker, p_minutes, p_tonnes, p_workers) as rate) r
$$;

create or replace function public.create_quick_job(
  p_category uuid, p_title text, p_description text, p_address text, p_area text,
  p_lat double precision, p_lng double precision, p_start_at timestamptz,
  p_duration_minutes integer, p_workers integer, p_photo_url text default null,
  p_weight_tonnes numeric default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_job uuid;
  v_rate integer;
  v_cat public.categories;
  w record;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into v_cat from public.categories where id = p_category and active;
  if not found then raise exception 'unknown category'; end if;
  v_rate := public.job_labour(p_category, null, p_duration_minutes, p_weight_tonnes, p_workers);

  insert into public.jobs (customer_id, category_id, job_type, title, description, address, area,
                           lat, lng, start_at, duration_minutes, workers_needed, rate_per_worker,
                           platform_fee, photo_url, weight_tonnes)
  values (auth.uid(), p_category, 'quick', coalesce(nullif(trim(p_title), ''), v_cat.name_en),
          p_description, p_address, p_area, p_lat, p_lng, coalesce(p_start_at, now()),
          p_duration_minutes, p_workers, v_rate, public.customer_fee(v_rate), p_photo_url,
          case when v_cat.price_unit = 'tonne' then p_weight_tonnes end)
  returning id into v_job;

  for w in
    select wp.user_id from public.worker_profiles wp
    join public.worker_private pr on pr.user_id = wp.user_id
    cross join public.app_settings s
    where wp.verified and wp.available and p_category = any (wp.category_ids) and s.id = 1
      and public.distance_km(p_lat, p_lng, pr.home_lat, pr.home_lng) <= s.search_radius_km
  loop
    perform public.notify(w.user_id, 'New quick job nearby', v_cat.name_en || ' · ' || coalesce(p_area, p_address),
                          '/w/jobs/' || v_job);
  end loop;
  return v_job;
end $$;

create or replace function public.book_worker(
  p_worker uuid, p_category uuid, p_description text, p_address text, p_area text,
  p_lat double precision, p_lng double precision, p_start_at timestamptz, p_duration_minutes integer,
  p_weight_tonnes numeric default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_job uuid;
  v_booking uuid;
  v_amount integer;
  v_timeout integer;
  v_cat public.categories;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if p_worker = auth.uid() then raise exception 'cannot book yourself'; end if;
  select * into v_cat from public.categories where id = p_category and active;
  if not found then raise exception 'unknown category'; end if;
  if not exists (select 1 from public.worker_profiles where user_id = p_worker and verified
                 and p_category = any (category_ids)) then
    raise exception 'partner not available for this category';
  end if;
  if not exists (select 1 from public.worker_profiles where user_id = p_worker and available) then
    raise exception 'partner is offline right now';
  end if;
  select request_timeout_minutes into v_timeout from public.app_settings where id = 1;
  v_amount := public.job_labour(p_category, p_worker, p_duration_minutes, p_weight_tonnes, 1);

  insert into public.jobs (customer_id, category_id, job_type, title, description, address, area,
                           lat, lng, start_at, duration_minutes, workers_needed, rate_per_worker,
                           platform_fee, status, weight_tonnes)
  values (auth.uid(), p_category, 'daily', v_cat.name_en, p_description, p_address, p_area, p_lat, p_lng,
          coalesce(p_start_at, now()), p_duration_minutes, 1, v_amount, public.customer_fee(v_amount), 'booked',
          case when v_cat.price_unit = 'tonne' then p_weight_tonnes end)
  returning id into v_job;

  insert into public.bookings (job_id, customer_id, worker_id, status, amount, platform_fee, worker_commission, expires_at)
  values (v_job, auth.uid(), p_worker, 'requested', v_amount, public.customer_fee(v_amount),
          public.worker_commission(v_amount), now() + make_interval(mins => v_timeout))
  returning id into v_booking;

  perform public.notify(p_worker, 'New booking request', v_cat.name_en || ' · ' || coalesce(p_area, p_address),
                        '/w/bookings/' || v_booking);
  return v_job;
end $$;

create or replace function public.accept_job(p_job uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_job public.jobs;
  v_filled integer;
  v_booking uuid;
begin
  if not public.is_verified_worker() then raise exception 'partner not verified'; end if;
  if not exists (select 1 from public.worker_profiles where user_id = auth.uid() and available) then
    raise exception 'turn on "Available for work" to take jobs';
  end if;
  select * into v_job from public.jobs where id = p_job for update;
  if not found or v_job.status <> 'open' then raise exception 'job is no longer open'; end if;
  if v_job.customer_id = auth.uid() then raise exception 'cannot accept your own job'; end if;
  if not exists (select 1 from public.worker_profiles where user_id = auth.uid()
                 and v_job.category_id = any (category_ids)) then
    raise exception 'job is not in your skills';
  end if;
  if exists (select 1 from public.bookings where job_id = p_job and worker_id = auth.uid()) then
    raise exception 'you already took or cancelled this job';
  end if;
  select count(*) into v_filled from public.bookings where job_id = p_job
    and status in ('accepted', 'on_the_way', 'in_progress', 'completed');
  if v_filled >= v_job.workers_needed then raise exception 'all slots are filled'; end if;

  insert into public.bookings (job_id, customer_id, worker_id, status, amount, platform_fee, worker_commission, responded_at)
  values (p_job, v_job.customer_id, auth.uid(), 'accepted', v_job.rate_per_worker, v_job.platform_fee,
          public.worker_commission(v_job.rate_per_worker), now())
  returning id into v_booking;

  if v_filled + 1 >= v_job.workers_needed then
    update public.jobs set status = 'booked' where id = p_job;
  end if;
  perform public.notify(v_job.customer_id, 'Partner accepted your job',
                        (v_filled + 1) || ' of ' || v_job.workers_needed || ' partners confirmed', '/c/jobs/' || p_job);
  return v_booking;
end $$;

-- Check-out also recomputes both fees, since time-billed amounts can grow with approved overtime.
create or replace function public.verify_attendance_otp(p_booking uuid, p_otp text,
                                                        p_lat double precision default null,
                                                        p_lng double precision default null)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_job public.jobs;
  v_otp public.booking_otps;
  v_worked integer;
  v_billed integer;
  v_amount integer;
  v_fee integer;
begin
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid() for update;
  if not found then raise exception 'not your booking'; end if;
  select * into v_otp from public.booking_otps where booking_id = p_booking for update;
  if not found then
    return json_build_object('ok', false, 'error', 'otp_not_issued');
  end if;
  if v_otp.locked_until is not null and v_otp.locked_until > now() then
    return json_build_object('ok', false, 'error', 'locked', 'locked_until', v_otp.locked_until);
  end if;
  if v_otp.otp_hash <> encode(sha256(convert_to(p_booking::text || ':' || coalesce(p_otp, ''), 'UTF8')), 'hex') then
    update public.booking_otps set attempts = attempts + 1,
      locked_until = case when attempts + 1 >= 3 then now() + interval '15 minutes' end
    where booking_id = p_booking;
    return json_build_object('ok', false, 'error', 'wrong_otp', 'attempts_left', greatest(0, 2 - v_otp.attempts));
  end if;

  select * into v_job from public.jobs where id = v_b.job_id;

  if v_otp.kind = 'in' then
    if v_b.status not in ('accepted', 'on_the_way') then
      return json_build_object('ok', false, 'error', 'bad_status');
    end if;
    insert into public.attendance_logs (booking_id, kind, lat, lng) values (p_booking, 'in', p_lat, p_lng);
    update public.bookings set status = 'in_progress', check_in_at = now() where id = p_booking;
    update public.jobs set status = 'in_progress' where id = v_b.job_id and status in ('open', 'booked');
    perform public.notify(v_b.customer_id, 'Work started', 'Check-in confirmed with OTP', '/c/jobs/' || v_b.job_id);
  else
    if v_b.status <> 'in_progress' then
      return json_build_object('ok', false, 'error', 'bad_status');
    end if;
    insert into public.attendance_logs (booking_id, kind, lat, lng) values (p_booking, 'out', p_lat, p_lng);
    if v_job.weight_tonnes is not null then
      v_amount := v_b.amount;
    else
      v_worked := ceil(extract(epoch from (now() - v_b.check_in_at)) / 60.0)::int;
      v_billed := greatest(v_job.duration_minutes,
                           least(v_worked, v_job.duration_minutes + v_b.extra_minutes_approved));
      v_amount := public.labour_amount(v_job.category_id,
                                       case when v_job.job_type = 'daily' then v_b.worker_id end, v_billed);
    end if;
    v_fee := public.customer_fee(v_amount);
    update public.bookings set status = 'completed', check_out_at = now(), amount = v_amount,
      platform_fee = v_fee, worker_commission = public.worker_commission(v_amount), extra_minutes_requested = 0
    where id = p_booking;
    update public.worker_profiles set jobs_completed = jobs_completed + 1 where user_id = v_b.worker_id;
    if exists (select 1 from public.bookings where job_id = v_b.job_id
               and status in ('accepted', 'on_the_way', 'in_progress')) then
      perform public.notify(v_b.customer_id, 'Work completed',
        coalesce((select full_name from public.profiles where id = v_b.worker_id), 'Partner')
          || ' finished · ₹' || (v_amount + v_fee),
        '/c/jobs/' || v_b.job_id);
    else
      perform public.notify(v_b.customer_id, 'Work completed',
        'Please pay ₹' || (select sum(amount + platform_fee) from public.bookings
                           where job_id = v_b.job_id and status = 'completed' and paid_at is null),
        '/c/jobs/' || v_b.job_id);
    end if;
  end if;
  delete from public.booking_otps where booking_id = p_booking;
  return json_build_object('ok', true, 'kind', v_otp.kind);
end $$;

-- ---------------------------------------------------------------------------
-- Customer cancellations and their charge
-- ---------------------------------------------------------------------------
-- Unpaid cancellation charges are customer ledger rows: 'cancellation_fee' (negative) and,
-- once collected, 'cancellation_fee_paid' (positive). What is owed is minus their sum.
create or replace function public.cancellation_dues(p_customer uuid) returns integer
language sql stable security definer set search_path = public as $$
  select greatest(0, -coalesce(sum(amount), 0))::int from public.wallet_ledger
  where user_id = p_customer and reason in ('cancellation_fee', 'cancellation_fee_paid')
$$;

-- For the cancel dialog and the bill: free cancellations left, the charge, and what is owed now.
create or replace function public.my_cancellation_status() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'free_left', greatest(0, s.free_cancellations - (
      select count(*) from public.jobs j where j.customer_id = auth.uid() and j.cancelled_by = 'customer'
        and j.updated_at > now() - make_interval(days => s.cancellation_window_days))),
    'fee', s.cancellation_fee,
    'window_days', s.cancellation_window_days,
    'dues', public.cancellation_dues(auth.uid()))
  from public.app_settings s where s.id = 1
$$;

-- Now returns the charge applied, so the return type changes.
drop function public.cancel_job(uuid);
create function public.cancel_job(p_job uuid) returns json
language plpgsql security definer set search_path = public as $$
declare
  b record;
  s public.app_settings;
  v_recent integer;
  v_charge integer := 0;
  v_job public.jobs;
begin
  select * into v_job from public.jobs where id = p_job and customer_id = auth.uid() for update;
  if not found then raise exception 'not your job'; end if;
  if v_job.status = 'cancelled' then raise exception 'job is already cancelled'; end if;
  if exists (select 1 from public.bookings where job_id = p_job
             and status in ('on_the_way', 'in_progress', 'completed')) then
    raise exception 'job already started';
  end if;
  select * into s from public.app_settings where id = 1;
  select count(*) into v_recent from public.jobs
  where customer_id = auth.uid() and cancelled_by = 'customer'
    and updated_at > now() - make_interval(days => s.cancellation_window_days);
  if v_recent >= s.free_cancellations and s.cancellation_fee > 0 then
    v_charge := s.cancellation_fee;
    insert into public.wallet_ledger (user_id, amount, reason) values (auth.uid(), -v_charge, 'cancellation_fee');
  end if;

  for b in select id, worker_id from public.bookings where job_id = p_job and status in ('requested', 'accepted') loop
    update public.bookings set status = 'cancelled', cancelled_at = now(), cancelled_by = 'customer' where id = b.id;
    perform public.notify(b.worker_id, 'Job cancelled', 'The customer cancelled this job', '/w/bookings/' || b.id);
  end loop;
  update public.jobs set status = 'cancelled', cancelled_by = 'customer' where id = p_job;
  return json_build_object('charge', v_charge);
end $$;

create or replace function public.expire_stale_requests() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  with expired as (
    update public.bookings set status = 'expired', responded_at = now()
    where status = 'requested' and expires_at < now()
    returning job_id, customer_id
  )
  select count(*) into n from expired;
  -- Direct-booking jobs whose only request expired go back to cancelled.
  update public.jobs j set status = 'cancelled', cancelled_by = 'system'
  where j.job_type = 'daily' and j.status = 'booked'
    and not exists (select 1 from public.bookings b where b.job_id = j.id
                    and b.status not in ('rejected', 'expired', 'cancelled'));
  return n;
end $$;

create or replace function public.respond_booking(p_booking uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = public as $$
declare v_b public.bookings;
begin
  perform public.expire_stale_requests();
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid() for update;
  if not found then raise exception 'not your booking'; end if;
  if v_b.status <> 'requested' then raise exception 'request is %', v_b.status; end if;
  update public.bookings set status = case when p_accept then 'accepted'::public.booking_status
                                          else 'rejected'::public.booking_status end,
    responded_at = now()
  where id = p_booking;
  if not p_accept then
    update public.jobs set status = 'cancelled', cancelled_by = 'system' where id = v_b.job_id and job_type = 'daily';
  end if;
  perform public.notify(v_b.customer_id,
    case when p_accept then 'Booking accepted' else 'Booking declined' end,
    null, '/c/jobs/' || v_b.job_id);
end $$;

-- ---------------------------------------------------------------------------
-- Partner cancellations
-- ---------------------------------------------------------------------------
-- Cancellations since the partner's last completed job; the limit applies to these.
create or replace function public.worker_cancel_status() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'used', (select count(*) from public.bookings b where b.worker_id = auth.uid() and b.cancelled_by = 'worker'
             and b.cancelled_at > coalesce((select max(check_out_at) from public.bookings
                                            where worker_id = auth.uid() and status = 'completed'), '-infinity')),
    'limit', s.worker_cancel_limit)
  from public.app_settings s where s.id = 1
$$;

create or replace function public.worker_cancel_booking(p_booking uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_job public.jobs;
  v_used integer;
  v_limit integer;
begin
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid() for update;
  if not found then raise exception 'not your booking'; end if;
  if v_b.status not in ('accepted', 'on_the_way') then raise exception 'this job can no longer be cancelled'; end if;
  select (st->>'used')::int, (st->>'limit')::int into v_used, v_limit
  from (select public.worker_cancel_status() as st) x;
  if v_used >= v_limit then
    raise exception 'you have used your % cancellations: complete this job to cancel again', v_limit;
  end if;

  update public.bookings set status = 'cancelled', cancelled_at = now(), cancelled_by = 'worker' where id = p_booking;
  select * into v_job from public.jobs where id = v_b.job_id for update;
  if v_job.job_type = 'daily' then
    -- A direct booking had only this partner: the customer needs to book someone else.
    update public.jobs set status = 'cancelled', cancelled_by = 'system' where id = v_job.id;
    perform public.notify(v_b.customer_id, 'Partner cancelled',
      'Your partner cancelled. Please book another partner.', '/c/jobs/' || v_job.id);
  else
    -- A quick job reopens the freed slot for other partners nearby.
    update public.jobs set status = 'open' where id = v_job.id and status = 'booked';
    perform public.notify(v_b.customer_id, 'Partner cancelled',
      'We are finding another partner for your job.', '/c/jobs/' || v_job.id);
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Payment: percentage fees and cancellation charges
-- ---------------------------------------------------------------------------
--  'upi'                  platform gateway; the partner is credited their labour minus commission.
--  'worker_upi' / 'cash'  paid to the partner directly; the partner is credited what they collected
--                         and debited the service fee, the commission and any cancellation charge.
-- Outstanding cancellation charges are added to the first booking's payment.
create or replace function public.mock_pay_job(p_job uuid, p_success boolean, p_method text default 'upi') returns json
language plpgsql security definer set search_path = public as $$
declare
  v_job public.jobs;
  b record;
  v_total integer := 0;
  v_direct boolean := p_method in ('worker_upi', 'cash');
  v_ref text := case when p_method in ('worker_upi', 'cash') then p_method || '_' else 'pay_mock_' end
                || substr(md5(random()::text), 1, 14);
  v_order text := 'order_mock_' || substr(md5(random()::text), 1, 14);
  v_count integer := 0;
  v_dues integer;
  v_extra integer;
begin
  if p_method not in ('upi', 'worker_upi', 'cash') then raise exception 'unknown payment method'; end if;
  select * into v_job from public.jobs where id = p_job and customer_id = auth.uid() for update;
  if not found then raise exception 'not your job'; end if;
  v_dues := public.cancellation_dues(auth.uid());

  for b in select * from public.bookings where job_id = p_job and status = 'completed' and paid_at is null
           order by created_at for update loop
    v_count := v_count + 1;
    v_extra := case when v_count = 1 then v_dues else 0 end;
    v_total := v_total + b.amount + b.platform_fee + v_extra;
    insert into public.payments (job_id, booking_id, customer_id, gateway, gateway_order_id, gateway_payment_id,
                                 method, amount, status)
    values (p_job, b.id, auth.uid(), case when v_direct then 'direct' else 'mock' end, v_order,
            case when p_success then v_ref end, p_method, b.amount + b.platform_fee + v_extra,
            case when p_success then 'success'::public.payment_status else 'failed'::public.payment_status end);
    if p_success then
      update public.bookings set paid_at = now() where id = b.id;
      if v_direct then
        insert into public.wallet_ledger (user_id, amount, reason, booking_id)
        values (b.worker_id, b.amount + b.platform_fee + v_extra, 'direct_payment', b.id),
               (b.worker_id, -(b.platform_fee + b.worker_commission + v_extra), 'platform_fee_due', b.id);
        perform public.notify(b.worker_id,
          case when p_method = 'cash' then 'Paid in cash' else 'Paid to your UPI' end,
          '₹' || (b.amount + b.platform_fee + v_extra) || ' · ' || v_job.code
            || ' · due to Kamvale ₹' || (b.platform_fee + b.worker_commission + v_extra), '/w/earnings');
      else
        insert into public.wallet_ledger (user_id, amount, reason, booking_id)
        values (b.worker_id, b.amount, 'job_payment', b.id),
               (b.worker_id, -b.worker_commission, 'commission', b.id);
        perform public.notify(b.worker_id, 'Payment received',
          '₹' || (b.amount - b.worker_commission) || ' · ' || v_job.code, '/w/earnings');
      end if;
    end if;
  end loop;

  if v_count = 0 then raise exception 'nothing to pay'; end if;
  if p_success and v_dues > 0 then
    insert into public.wallet_ledger (user_id, amount, reason) values (auth.uid(), v_dues, 'cancellation_fee_paid');
  end if;

  if p_success and not exists (select 1 from public.bookings where job_id = p_job
                               and status not in ('completed', 'rejected', 'expired', 'cancelled')) then
    update public.jobs set status = 'completed' where id = p_job;
  end if;

  return json_build_object('success', p_success, 'amount', v_total, 'payment_ref', v_ref,
                           'order_id', v_order, 'paid_at', now(), 'method', p_method, 'cancellation_charges', v_dues);
end $$;

create or replace function public.admin_dashboard_stats() returns json
language plpgsql stable security definer set search_path = public as $$
declare r json;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  select json_build_object(
    'bookings_today', (select count(*) from public.bookings where created_at >= date_trunc('day', now())),
    'jobs_today', (select count(*) from public.jobs where created_at >= date_trunc('day', now())),
    'active_jobs', (select count(*) from public.bookings where status in ('accepted', 'on_the_way', 'in_progress')),
    'open_requests', (select count(*) from public.jobs where status = 'open'),
    'revenue_today', (select coalesce(sum(amount), 0) from public.payments
                      where status = 'success' and created_at >= date_trunc('day', now())),
    'revenue_total', (select coalesce(sum(amount), 0) from public.payments where status = 'success'),
    'platform_fees_total', (select coalesce(sum(b.platform_fee + b.worker_commission), 0) from public.bookings b where b.paid_at is not null),
    'new_workers', (select count(*) from public.worker_profiles where created_at >= now() - interval '7 days'),
    'pending_workers', (select count(*) from public.worker_profiles where status = 'pending'),
    'workers_online', (select count(*) from public.worker_profiles where available and verified),
    'customers', (select count(*) from public.profiles where role = 'customer'),
    'open_complaints', (select count(*) from public.complaints where status in ('open', 'in_review')),
    'completion_rate', (select case when count(*) = 0 then 0 else round(100.0 * count(*) filter (where status = 'completed') / count(*)) end
                        from public.bookings where status not in ('requested', 'accepted', 'on_the_way', 'in_progress')),
    'daily', (select coalesce(json_agg(d order by d.day), '[]'::json) from (
                select to_char(g.day, 'YYYY-MM-DD') as day,
                  (select count(*) from public.jobs j where j.created_at >= g.day and j.created_at < g.day + interval '1 day') as jobs,
                  (select count(*) from public.bookings b where b.status = 'completed'
                     and b.check_out_at >= g.day and b.check_out_at < g.day + interval '1 day') as completed
                from generate_series(date_trunc('day', now()) - interval '6 days', date_trunc('day', now()), interval '1 day') g(day)
              ) d)
  ) into r;
  return r;
end $$;

-- ---------------------------------------------------------------------------
-- Phone numbers stay private; in-app chat instead
-- ---------------------------------------------------------------------------
drop function public.get_contact_phone(uuid);

create table public.booking_messages (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id) on delete cascade,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index booking_messages_booking_idx on public.booking_messages (booking_id, created_at);
create trigger booking_messages_updated_at before update on public.booking_messages
  for each row execute function public.set_updated_at();
alter table public.booking_messages enable row level security;

create policy booking_messages_select on public.booking_messages for select to authenticated
  using (public.is_admin() or exists (select 1 from public.bookings b where b.id = booking_id
         and (b.customer_id = auth.uid() or b.worker_id = auth.uid())));
-- No insert policy: messages go through send_booking_message, which checks the rules.

-- Sends a chat message on a live booking. Refuses anything that looks like a phone number,
-- so numbers cannot be shared through chat either.
create or replace function public.send_booking_message(p_booking uuid, p_body text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_body text := trim(coalesce(p_body, ''));
  v_id uuid;
begin
  select * into v_b from public.bookings where id = p_booking
    and (customer_id = auth.uid() or worker_id = auth.uid());
  if not found then raise exception 'not your booking'; end if;
  if v_b.status not in ('requested', 'accepted', 'on_the_way', 'in_progress') then
    raise exception 'chat is closed for this booking';
  end if;
  if v_body = '' then raise exception 'message is empty'; end if;
  if char_length(v_body) > 500 then raise exception 'message is too long'; end if;
  -- 10 digits in a row, allowing spaces, dots, dashes or brackets between them (+91 98765 43210).
  if v_body ~ '([0-9][ ().-]*){10}' then
    raise exception 'phone numbers cannot be shared in chat';
  end if;
  insert into public.booking_messages (booking_id, sender_id, body) values (p_booking, auth.uid(), v_body)
  returning id into v_id;
  return v_id;
end $$;

alter publication supabase_realtime add table public.booking_messages;

-- New functions follow the same rule as the rest: signed-in users only.
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated, service_role;

-- Workers are "Kamvale Partners" in everything the customer reads.
create or replace function public.start_trip(p_booking uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_b public.bookings;
begin
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid() for update;
  if not found then raise exception 'not your booking'; end if;
  if v_b.status <> 'accepted' then raise exception 'booking is %', v_b.status; end if;
  update public.bookings set status = 'on_the_way', on_the_way_at = now() where id = p_booking;
  perform public.notify(v_b.customer_id, 'Partner is on the way', null, '/c/jobs/' || v_b.job_id);
end $$;
