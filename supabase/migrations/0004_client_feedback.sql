-- Client feedback, December 2026:
--  * Loading & unloading is priced per tonne of goods, not by the day or hour.
--  * Workers answer a direct request within 5 minutes; jobs are searched within 2.5 km.
--  * Workers get jobs only while "Available for work" is on.
--  * Workers record their age, and their own UPI QR code; customers can pay the worker
--    directly by that QR or in cash, besides the platform UPI gateway.
--  * Customers can see verified workers who are online near them.
--  * The app is English only: Hindi names and language preferences are retired.

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
alter table public.app_settings
  alter column search_radius_km type numeric(4, 1),
  alter column search_radius_km set default 2.5,
  alter column request_timeout_minutes set default 5;
update public.app_settings set search_radius_km = 2.5, request_timeout_minutes = 5 where id = 1;

-- ---------------------------------------------------------------------------
-- English only
-- ---------------------------------------------------------------------------
alter table public.categories alter column name_hi drop not null;
update public.categories set name_hi = null;
update public.profiles set language = 'en' where language <> 'en';

-- ---------------------------------------------------------------------------
-- Per-tonne pricing
-- ---------------------------------------------------------------------------
alter table public.categories
  add column price_unit text not null default 'time' check (price_unit in ('time', 'tonne')),
  add column tonne_rate integer check (tonne_rate is null or tonne_rate > 0); -- ₹ per tonne, whole job
alter table public.categories add constraint categories_tonne_rate_set
  check (price_unit <> 'tonne' or tonne_rate is not null);
update public.categories set price_unit = 'tonne', tonne_rate = 200 where slug = 'loading';

alter table public.jobs
  add column weight_tonnes numeric(6, 1) check (weight_tonnes is null or weight_tonnes between 0.5 and 500);

-- Labour for one worker. Per-tonne trades split the job's tonnage price between the workers;
-- the rest are hourly for short jobs and the daily rate per 8 h day for long ones.
create or replace function public.job_labour(p_category uuid, p_worker uuid, p_minutes integer,
                                             p_tonnes numeric, p_workers integer)
returns integer language plpgsql stable security definer set search_path = public as $$
declare c public.categories;
begin
  select * into c from public.categories where id = p_category;
  if not found then raise exception 'unknown category'; end if;
  if c.price_unit = 'tonne' then
    if p_tonnes is null or p_tonnes <= 0 then raise exception 'weight in tonnes is required'; end if;
    return ceil(c.tonne_rate * p_tonnes / greatest(p_workers, 1))::int;
  end if;
  return public.labour_amount(p_category, p_worker, p_minutes);
end $$;

drop function public.price_quote(uuid, integer, integer, uuid);
create function public.price_quote(p_category uuid, p_minutes integer, p_workers integer,
                                   p_worker uuid default null, p_tonnes numeric default null)
returns json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'rate_per_worker', r.rate,
    'platform_fee', s.platform_fee_per_worker,
    'labour_total', r.rate * p_workers,
    'fee_total', s.platform_fee_per_worker * p_workers,
    'total', (r.rate + s.platform_fee_per_worker) * p_workers)
  from public.app_settings s,
       lateral (select public.job_labour(p_category, p_worker, p_minutes, p_tonnes, p_workers) as rate) r
  where s.id = 1
$$;

-- ---------------------------------------------------------------------------
-- Worker profile: age, payment QR, cash
-- ---------------------------------------------------------------------------
alter table public.worker_profiles
  add column age integer check (age is null or age between 18 and 70);
alter table public.worker_private
  add column upi_qr_url text,
  add column accepts_cash boolean not null default true;

-- ---------------------------------------------------------------------------
-- Customer functions
-- ---------------------------------------------------------------------------
drop function public.search_workers(uuid, double precision, double precision, double precision, numeric, integer, boolean);
create function public.search_workers(
  p_category uuid, p_lat double precision, p_lng double precision,
  p_radius_km double precision default 2.5, p_min_rating numeric default 0,
  p_max_rate integer default null, p_available_only boolean default false)
returns table (
  user_id uuid, full_name text, avatar_url text, category_ids uuid[], bio text,
  experience_years integer, home_area text, available boolean, rating_avg numeric,
  rating_count integer, jobs_completed integer, daily_rate integer, distance_km double precision, age integer)
language sql stable security definer set search_path = public as $$
  select * from (
    select w.user_id, p.full_name, p.avatar_url, w.category_ids, w.bio, w.experience_years,
           w.home_area, w.available, w.rating_avg, w.rating_count, w.jobs_completed,
           coalesce(w.daily_rate, c.daily_rate) as daily_rate,
           round(public.distance_km(p_lat, p_lng, wp.home_lat, wp.home_lng)::numeric, 1)::double precision as distance_km,
           w.age
    from public.worker_profiles w
    join public.profiles p on p.id = w.user_id
    join public.worker_private wp on wp.user_id = w.user_id
    join public.categories c on c.id = p_category
    where w.verified and p_category = any (w.category_ids)
      and wp.home_lat is not null
      and (not p_available_only or w.available)
      and w.rating_avg >= coalesce(p_min_rating, 0)
  ) s
  where s.distance_km <= p_radius_km
    and (p_max_rate is null or s.daily_rate <= p_max_rate)
  order by s.available desc, s.distance_km, s.rating_avg desc
$$;

drop function public.get_worker_card(uuid, double precision, double precision);
create function public.get_worker_card(p_worker uuid, p_lat double precision, p_lng double precision)
returns table (
  user_id uuid, full_name text, avatar_url text, category_ids uuid[], bio text,
  experience_years integer, home_area text, available boolean, rating_avg numeric,
  rating_count integer, jobs_completed integer, daily_rate integer, distance_km double precision, age integer)
language sql stable security definer set search_path = public as $$
  select w.user_id, p.full_name, p.avatar_url, w.category_ids, w.bio, w.experience_years,
         w.home_area, w.available, w.rating_avg, w.rating_count, w.jobs_completed,
         coalesce(w.daily_rate, (select c.daily_rate from public.categories c
                                 where c.id = w.category_ids[1])),
         round(public.distance_km(p_lat, p_lng, wp.home_lat, wp.home_lng)::numeric, 1)::double precision,
         w.age
  from public.worker_profiles w
  join public.profiles p on p.id = w.user_id
  join public.worker_private wp on wp.user_id = w.user_id
  where w.user_id = p_worker and w.verified
$$;

-- Verified workers who are online ("looking for work") near the customer, any trade.
create function public.available_workers_nearby(p_lat double precision, p_lng double precision,
                                                p_radius_km double precision default 2.5)
returns table (
  user_id uuid, full_name text, avatar_url text, category_ids uuid[], bio text,
  experience_years integer, home_area text, available boolean, rating_avg numeric,
  rating_count integer, jobs_completed integer, daily_rate integer, distance_km double precision, age integer)
language sql stable security definer set search_path = public as $$
  select * from (
    select w.user_id, p.full_name, p.avatar_url, w.category_ids, w.bio, w.experience_years,
           w.home_area, w.available, w.rating_avg, w.rating_count, w.jobs_completed,
           coalesce(w.daily_rate, (select c.daily_rate from public.categories c where c.id = w.category_ids[1])),
           round(public.distance_km(p_lat, p_lng, wp.home_lat, wp.home_lng)::numeric, 1)::double precision as distance_km,
           w.age
    from public.worker_profiles w
    join public.profiles p on p.id = w.user_id
    join public.worker_private wp on wp.user_id = w.user_id
    where w.verified and w.available and wp.home_lat is not null
      and w.user_id <> coalesce(auth.uid(), '00000000-0000-0000-0000-000000000000')
  ) s
  where s.distance_km <= p_radius_km
  order by s.distance_km, s.rating_avg desc
  limit 20
$$;

drop function public.create_quick_job(uuid, text, text, text, text, double precision, double precision,
                                      timestamptz, integer, integer, text);
create function public.create_quick_job(
  p_category uuid, p_title text, p_description text, p_address text, p_area text,
  p_lat double precision, p_lng double precision, p_start_at timestamptz,
  p_duration_minutes integer, p_workers integer, p_photo_url text default null,
  p_weight_tonnes numeric default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_job uuid;
  v_fee integer;
  v_cat public.categories;
  w record;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into v_cat from public.categories where id = p_category and active;
  if not found then raise exception 'unknown category'; end if;
  select platform_fee_per_worker into v_fee from public.app_settings where id = 1;

  insert into public.jobs (customer_id, category_id, job_type, title, description, address, area,
                           lat, lng, start_at, duration_minutes, workers_needed, rate_per_worker,
                           platform_fee, photo_url, weight_tonnes)
  values (auth.uid(), p_category, 'quick', coalesce(nullif(trim(p_title), ''), v_cat.name_en),
          p_description, p_address, p_area, p_lat, p_lng, coalesce(p_start_at, now()),
          p_duration_minutes, p_workers,
          public.job_labour(p_category, null, p_duration_minutes, p_weight_tonnes, p_workers),
          v_fee, p_photo_url, case when v_cat.price_unit = 'tonne' then p_weight_tonnes end)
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

drop function public.book_worker(uuid, uuid, text, text, text, double precision, double precision,
                                 timestamptz, integer);
create function public.book_worker(
  p_worker uuid, p_category uuid, p_description text, p_address text, p_area text,
  p_lat double precision, p_lng double precision, p_start_at timestamptz, p_duration_minutes integer,
  p_weight_tonnes numeric default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_job uuid;
  v_booking uuid;
  v_amount integer;
  v_fee integer;
  v_timeout integer;
  v_cat public.categories;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if p_worker = auth.uid() then raise exception 'cannot book yourself'; end if;
  select * into v_cat from public.categories where id = p_category and active;
  if not found then raise exception 'unknown category'; end if;
  if not exists (select 1 from public.worker_profiles where user_id = p_worker and verified
                 and p_category = any (category_ids)) then
    raise exception 'worker not available for this category';
  end if;
  if not exists (select 1 from public.worker_profiles where user_id = p_worker and available) then
    raise exception 'worker is offline right now';
  end if;
  select platform_fee_per_worker, request_timeout_minutes into v_fee, v_timeout
  from public.app_settings where id = 1;
  v_amount := public.job_labour(p_category, p_worker, p_duration_minutes, p_weight_tonnes, 1);

  insert into public.jobs (customer_id, category_id, job_type, title, description, address, area,
                           lat, lng, start_at, duration_minutes, workers_needed, rate_per_worker,
                           platform_fee, status, weight_tonnes)
  values (auth.uid(), p_category, 'daily', v_cat.name_en, p_description, p_address, p_area, p_lat, p_lng,
          coalesce(p_start_at, now()), p_duration_minutes, 1, v_amount, v_fee, 'booked',
          case when v_cat.price_unit = 'tonne' then p_weight_tonnes end)
  returning id into v_job;

  insert into public.bookings (job_id, customer_id, worker_id, status, amount, platform_fee, expires_at)
  values (v_job, auth.uid(), p_worker, 'requested', v_amount, v_fee, now() + make_interval(mins => v_timeout))
  returning id into v_booking;

  perform public.notify(p_worker, 'New booking request', v_cat.name_en || ' · ' || coalesce(p_area, p_address),
                        '/w/bookings/' || v_booking);
  return v_job;
end $$;

-- How the customer can pay each worker directly: their UPI ID, QR image and whether they take cash.
-- Only for the customer's own completed bookings.
create function public.get_worker_payment_info(p_job uuid)
returns table (booking_id uuid, worker_id uuid, full_name text, upi_id text, upi_qr_url text, accepts_cash boolean)
language sql stable security definer set search_path = public as $$
  select b.id, b.worker_id, p.full_name, pr.upi_id, pr.upi_qr_url, pr.accepts_cash
  from public.bookings b
  join public.profiles p on p.id = b.worker_id
  left join public.worker_private pr on pr.user_id = b.worker_id
  where b.job_id = p_job and b.customer_id = auth.uid() and b.status = 'completed'
$$;

-- Payment for every completed, unpaid booking of the job.
--  'upi'        platform gateway (dummy now, Razorpay later); the worker is credited their labour.
--  'worker_upi' / 'cash'  paid to the worker directly; the worker is credited what they collected
--               and debited the platform fee, which they now owe Kamvale.
drop function public.mock_pay_job(uuid, boolean);
create function public.mock_pay_job(p_job uuid, p_success boolean, p_method text default 'upi') returns json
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
begin
  if p_method not in ('upi', 'worker_upi', 'cash') then raise exception 'unknown payment method'; end if;
  select * into v_job from public.jobs where id = p_job and customer_id = auth.uid() for update;
  if not found then raise exception 'not your job'; end if;

  for b in select * from public.bookings where job_id = p_job and status = 'completed' and paid_at is null for update loop
    v_count := v_count + 1;
    v_total := v_total + b.amount + b.platform_fee;
    insert into public.payments (job_id, booking_id, customer_id, gateway, gateway_order_id, gateway_payment_id,
                                 method, amount, status)
    values (p_job, b.id, auth.uid(), case when v_direct then 'direct' else 'mock' end, v_order,
            case when p_success then v_ref end, p_method, b.amount + b.platform_fee,
            case when p_success then 'success'::public.payment_status else 'failed'::public.payment_status end);
    if p_success then
      update public.bookings set paid_at = now() where id = b.id;
      if v_direct then
        insert into public.wallet_ledger (user_id, amount, reason, booking_id)
        values (b.worker_id, b.amount + b.platform_fee, 'direct_payment', b.id),
               (b.worker_id, -b.platform_fee, 'platform_fee_due', b.id);
        perform public.notify(b.worker_id,
          case when p_method = 'cash' then 'Paid in cash' else 'Paid to your UPI' end,
          '₹' || (b.amount + b.platform_fee) || ' · ' || v_job.code || ' · fee due ₹' || b.platform_fee, '/w/earnings');
      else
        insert into public.wallet_ledger (user_id, amount, reason, booking_id)
        values (b.worker_id, b.amount, 'job_payment', b.id);
        perform public.notify(b.worker_id, 'Payment received', '₹' || b.amount || ' · ' || v_job.code,
                              '/w/earnings');
      end if;
    end if;
  end loop;

  if v_count = 0 then raise exception 'nothing to pay'; end if;

  if p_success and not exists (select 1 from public.bookings where job_id = p_job
                               and status not in ('completed', 'rejected', 'expired', 'cancelled')) then
    update public.jobs set status = 'completed' where id = p_job;
  end if;

  return json_build_object('success', p_success, 'amount', v_total, 'payment_ref', v_ref,
                           'order_id', v_order, 'paid_at', now(), 'method', p_method);
end $$;

-- ---------------------------------------------------------------------------
-- Worker functions
-- ---------------------------------------------------------------------------
-- Open quick jobs near the worker, only while they are online.
drop function public.nearby_open_jobs(double precision);
create function public.nearby_open_jobs(p_radius_km double precision default 2.5)
returns table (
  id uuid, code text, title text, description text, category_id uuid, area text, address text,
  lat double precision, lng double precision, start_at timestamptz, duration_minutes integer,
  workers_needed integer, slots_filled integer, rate_per_worker integer, photo_url text,
  customer_name text, distance_km double precision, created_at timestamptz, weight_tonnes numeric)
language sql stable security definer set search_path = public as $$
  select j.id, j.code, j.title, j.description, j.category_id, j.area, j.address, j.lat, j.lng, j.start_at,
         j.duration_minutes, j.workers_needed,
         (select count(*)::int from public.bookings b where b.job_id = j.id
          and b.status in ('accepted', 'on_the_way', 'in_progress', 'completed')),
         j.rate_per_worker, j.photo_url, cp.full_name,
         round(public.distance_km(pr.home_lat, pr.home_lng, j.lat, j.lng)::numeric, 1)::double precision as d,
         j.created_at, j.weight_tonnes
  from public.jobs j
  join public.profiles cp on cp.id = j.customer_id
  join public.worker_profiles w on w.user_id = auth.uid()
  join public.worker_private pr on pr.user_id = auth.uid()
  where w.verified and w.available and j.status = 'open' and j.job_type = 'quick'
    and j.category_id = any (w.category_ids)
    and j.customer_id <> auth.uid()
    and not exists (select 1 from public.bookings b where b.job_id = j.id and b.worker_id = auth.uid())
    and public.distance_km(pr.home_lat, pr.home_lng, j.lat, j.lng) <= p_radius_km
  order by d
$$;

-- Offline workers cannot take open jobs either.
create or replace function public.accept_job(p_job uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_job public.jobs;
  v_filled integer;
  v_booking uuid;
begin
  if not public.is_verified_worker() then raise exception 'worker not verified'; end if;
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
  select count(*) into v_filled from public.bookings where job_id = p_job
    and status in ('accepted', 'on_the_way', 'in_progress', 'completed');
  if v_filled >= v_job.workers_needed then raise exception 'all slots are filled'; end if;

  insert into public.bookings (job_id, customer_id, worker_id, status, amount, platform_fee, responded_at)
  values (p_job, v_job.customer_id, auth.uid(), 'accepted', v_job.rate_per_worker, v_job.platform_fee, now())
  returning id into v_booking;

  if v_filled + 1 >= v_job.workers_needed then
    update public.jobs set status = 'booked' where id = p_job;
  end if;
  perform public.notify(v_job.customer_id, 'Worker accepted your job',
                        (v_filled + 1) || ' of ' || v_job.workers_needed || ' workers confirmed', '/c/jobs/' || p_job);
  return v_booking;
end $$;

-- Per-tonne jobs are a fixed price: check-out keeps the agreed amount instead of billing time.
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
    update public.bookings set status = 'completed', check_out_at = now(), amount = v_amount,
      extra_minutes_requested = 0
    where id = p_booking;
    update public.worker_profiles set jobs_completed = jobs_completed + 1 where user_id = v_b.worker_id;
    if exists (select 1 from public.bookings where job_id = v_b.job_id
               and status in ('accepted', 'on_the_way', 'in_progress')) then
      perform public.notify(v_b.customer_id, 'Work completed',
        coalesce((select full_name from public.profiles where id = v_b.worker_id), 'Worker')
          || ' finished · ₹' || (v_amount + v_b.platform_fee),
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

-- Extra time does not apply to per-tonne jobs.
create or replace function public.request_extra_time(p_booking uuid, p_minutes integer) returns void
language plpgsql security definer set search_path = public as $$
declare v_b public.bookings;
begin
  if p_minutes not between 15 and 240 then raise exception 'invalid minutes'; end if;
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid() for update;
  if not found then raise exception 'not your booking'; end if;
  if v_b.status <> 'in_progress' then raise exception 'work not in progress'; end if;
  if exists (select 1 from public.jobs where id = v_b.job_id and weight_tonnes is not null) then
    raise exception 'this job is priced by weight, not time';
  end if;
  update public.bookings set extra_minutes_requested = p_minutes where id = p_booking;
  perform public.notify(v_b.customer_id, 'Extra time requested', '+' || p_minutes || ' min',
                        '/c/jobs/' || v_b.job_id);
end $$;

-- New functions follow the same rule as the rest: signed-in users only.
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated, service_role;

-- The customer home lists online workers live, so availability changes are broadcast.
alter publication supabase_realtime add table public.worker_profiles;
