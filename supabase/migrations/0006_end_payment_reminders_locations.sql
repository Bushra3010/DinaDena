-- Client feedback, 4 December 2026:
--  * The partner records how they were paid (cash or UPI to their own QR) when they enter the
--    customer's end OTP. The job ends and is marked paid in the same step, so Kamvale has proof
--    the partner took payment before ending the work.
--  * 5 minutes before lunch (1:00 PM on full-day jobs) and before the work end time, both the
--    customer and the partner get a notification and a ringtone.
--  * Live location both ways: the partner shares theirs from the moment they accept, and the
--    customer's phone shares its location while the partner is on the way.

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
alter table public.app_settings
  add column lunch_time time not null default '13:00',
  add column reminder_minutes integer not null default 5 check (reminder_minutes between 1 and 60);

-- ---------------------------------------------------------------------------
-- What the partner collects at check-out
-- ---------------------------------------------------------------------------
-- Labour billed if the partner checks out now: booked time, plus worked overtime up to what
-- the customer approved. Per-tonne jobs keep their agreed price.
create or replace function public.billed_amount(p_booking uuid) returns integer
language plpgsql stable security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_job public.jobs;
  v_worked integer;
begin
  select * into v_b from public.bookings where id = p_booking;
  select * into v_job from public.jobs where id = v_b.job_id;
  if v_job.weight_tonnes is not null or v_b.check_in_at is null then return v_b.amount; end if;
  v_worked := ceil(extract(epoch from (now() - v_b.check_in_at)) / 60.0)::int;
  return public.labour_amount(v_job.category_id, case when v_job.job_type = 'daily' then v_b.worker_id end,
    greatest(v_job.duration_minutes, least(v_worked, v_job.duration_minutes + v_b.extra_minutes_approved)));
end $$;

-- Shown to the partner before they end the work: what to collect from the customer.
create or replace function public.checkout_preview(p_booking uuid) returns json
language plpgsql stable security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_amount integer;
  v_dues integer;
begin
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid();
  if not found then raise exception 'not your booking'; end if;
  v_amount := public.billed_amount(p_booking);
  v_dues := public.cancellation_dues(v_b.customer_id);
  return json_build_object(
    'labour', v_amount,
    'service_fee', public.customer_fee(v_amount),
    'cancellation_charges', v_dues,
    'collect', v_amount + public.customer_fee(v_amount) + v_dues,
    'commission', public.worker_commission(v_amount),
    'take_home', v_amount - public.worker_commission(v_amount));
end $$;

-- Check-in starts work. Check-out needs the payment method the partner received; it fixes the
-- amount, records the payment as received by the partner and completes the booking.
drop function public.verify_attendance_otp(uuid, text, double precision, double precision);
create function public.verify_attendance_otp(p_booking uuid, p_otp text,
                                             p_lat double precision default null,
                                             p_lng double precision default null,
                                             p_payment_method text default null)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_job public.jobs;
  v_otp public.booking_otps;
  v_amount integer;
  v_fee integer;
  v_comm integer;
  v_dues integer;
  v_total integer;
  v_tag text := substr(md5(random()::text), 1, 14);
begin
  select * into v_b from public.bookings where id = p_booking and worker_id = auth.uid() for update;
  if not found then raise exception 'not your booking'; end if;
  select * into v_otp from public.booking_otps where booking_id = p_booking for update;
  if not found then
    return json_build_object('ok', false, 'error', 'otp_not_issued');
  end if;
  -- Ending work needs the payment method first, so a missing choice never costs an OTP try.
  if v_otp.kind = 'out' and coalesce(p_payment_method, '') not in ('cash', 'worker_upi') then
    return json_build_object('ok', false, 'error', 'payment_required');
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
    delete from public.booking_otps where booking_id = p_booking;
    return json_build_object('ok', true, 'kind', 'in');
  end if;

  if v_b.status <> 'in_progress' then
    return json_build_object('ok', false, 'error', 'bad_status');
  end if;
  insert into public.attendance_logs (booking_id, kind, lat, lng) values (p_booking, 'out', p_lat, p_lng);
  v_amount := public.billed_amount(p_booking);
  v_fee := public.customer_fee(v_amount);
  v_comm := public.worker_commission(v_amount);
  v_dues := public.cancellation_dues(v_b.customer_id);
  v_total := v_amount + v_fee + v_dues;

  update public.bookings set status = 'completed', check_out_at = now(), paid_at = now(), amount = v_amount,
    platform_fee = v_fee, worker_commission = v_comm, extra_minutes_requested = 0
  where id = p_booking;
  update public.worker_profiles set jobs_completed = jobs_completed + 1 where user_id = v_b.worker_id;

  -- The partner received the money: record it, credit what they collected and debit what they
  -- owe Kamvale (service fee, commission and any earlier cancellation charges of the customer).
  insert into public.payments (job_id, booking_id, customer_id, gateway, gateway_order_id, gateway_payment_id,
                               method, amount, status)
  values (v_b.job_id, p_booking, v_b.customer_id, 'direct', 'order_' || v_tag, p_payment_method || '_' || v_tag,
          p_payment_method, v_total, 'success');
  insert into public.wallet_ledger (user_id, amount, reason, booking_id)
  values (v_b.worker_id, v_total, 'direct_payment', p_booking),
         (v_b.worker_id, -(v_fee + v_comm + v_dues), 'platform_fee_due', p_booking);
  if v_dues > 0 then
    insert into public.wallet_ledger (user_id, amount, reason) values (v_b.customer_id, v_dues, 'cancellation_fee_paid');
  end if;

  if not exists (select 1 from public.bookings where job_id = v_b.job_id
                 and status in ('requested', 'accepted', 'on_the_way', 'in_progress')) then
    update public.jobs set status = 'completed' where id = v_b.job_id;
  end if;
  perform public.notify(v_b.customer_id, 'Work completed',
    coalesce((select full_name from public.profiles where id = v_b.worker_id), 'Partner') || ' received ₹' || v_total
      || case when p_payment_method = 'cash' then ' in cash' else ' by UPI' end,
    '/c/jobs/' || v_b.job_id);
  delete from public.booking_otps where booking_id = p_booking;
  return json_build_object('ok', true, 'kind', 'out', 'amount', v_total, 'method', p_payment_method);
end $$;

-- ---------------------------------------------------------------------------
-- Lunch and end-of-work reminders
-- ---------------------------------------------------------------------------
-- The apps work out when a reminder is due and call log_work_reminder; this table makes sure each
-- reminder is sent once per booking per day, even though both sides' apps may call it.
create table public.work_reminders (
  booking_id uuid not null references public.bookings (id) on delete cascade,
  kind text not null check (kind in ('lunch', 'end')),
  day date not null default current_date,
  created_at timestamptz not null default now(),
  primary key (booking_id, kind, day)
);
alter table public.work_reminders enable row level security;
create policy work_reminders_select on public.work_reminders for select to authenticated
  using (public.is_admin() or exists (select 1 from public.bookings b where b.id = booking_id
         and (b.customer_id = auth.uid() or b.worker_id = auth.uid())));

create or replace function public.log_work_reminder(p_booking uuid, p_kind text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_b public.bookings;
  v_title text;
  v_n integer;
begin
  if p_kind not in ('lunch', 'end') then raise exception 'unknown reminder'; end if;
  select * into v_b from public.bookings where id = p_booking
    and (customer_id = auth.uid() or worker_id = auth.uid());
  if not found then raise exception 'not your booking'; end if;
  if v_b.status <> 'in_progress' then return false; end if;
  insert into public.work_reminders (booking_id, kind) values (p_booking, p_kind) on conflict do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then return false; end if;
  v_title := case when p_kind = 'lunch' then 'Lunch time in 5 minutes' else 'Work ends in 5 minutes' end;
  perform public.notify(v_b.customer_id, v_title, null, '/c/jobs/' || v_b.job_id);
  perform public.notify(v_b.worker_id, v_title, null, '/w/bookings/' || p_booking);
  return true;
end $$;

-- ---------------------------------------------------------------------------
-- Live location both ways
-- ---------------------------------------------------------------------------
-- The partner now shares from acceptance, so the customer sees how far away they are.
drop policy locations_insert on public.worker_locations;
create policy locations_insert on public.worker_locations for insert to authenticated
  with check (worker_id = auth.uid() and exists (select 1 from public.bookings b
              where b.id = booking_id and b.worker_id = auth.uid()
              and b.status in ('accepted', 'on_the_way', 'in_progress')));

-- The customer's phone shares its location while the partner is on the way, until check-in.
create table public.customer_locations (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings (id) on delete cascade,
  customer_id uuid not null references public.profiles (id) on delete cascade,
  lat double precision not null,
  lng double precision not null,
  recorded_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index customer_locations_booking_idx on public.customer_locations (booking_id, recorded_at desc);
alter table public.customer_locations enable row level security;
create policy customer_locations_select on public.customer_locations for select to authenticated
  using (customer_id = auth.uid() or public.is_admin() or exists (select 1 from public.bookings b
         where b.id = booking_id and b.worker_id = auth.uid()));
create policy customer_locations_insert on public.customer_locations for insert to authenticated
  with check (customer_id = auth.uid() and exists (select 1 from public.bookings b
              where b.id = booking_id and b.customer_id = auth.uid() and b.status = 'on_the_way'));

alter publication supabase_realtime add table public.customer_locations;

-- New functions follow the same rule as the rest: signed-in users only.
revoke execute on all functions in schema public from public, anon;
grant execute on all functions in schema public to authenticated, service_role;
