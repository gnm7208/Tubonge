-- Closes the gaps found by tests/access.test.ts. Row rules (0003) said which rows a person could
-- touch but mostly not which columns or which values, so a raw request could do things the app never
-- offers. Safe to run once on the live project, in the SQL editor.

-- 1. Sign-up -------------------------------------------------------------------------------------
-- The role comes from the sign-up request, so asking for 'admin' made you one. Admins are made by
-- hand in the SQL editor.
create or replace function handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, role, full_name, phone, email, is_youth)
  values (
    new.id,
    case when new.raw_user_meta_data ->> 'role' = 'therapist' then 'therapist'::user_role else 'client'::user_role end,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    new.raw_user_meta_data ->> 'phone',
    new.email,
    coalesce((new.raw_user_meta_data ->> 'is_youth')::boolean, false)
  );
  return new;
end;
$$;

-- 2. Phone numbers and emails ----------------------------------------------------------------------
-- Names of approved therapists are public, but the same rows also gave out their phone and email.
revoke insert, select on profiles from anon, authenticated;
grant select (id, role, full_name, avatar_url, is_youth, created_at, updated_at) on profiles to anon, authenticated;

create or replace function admin_therapist_contacts()
returns table (profile_id uuid, email text, phone text)
language sql stable security definer set search_path = public as $$
  select p.id, p.email, p.phone
  from profiles p join therapists t on t.profile_id = p.id
  where is_admin();
$$;
revoke execute on function admin_therapist_contacts() from public, anon;
grant execute on function admin_therapist_contacts() to authenticated;

-- 3. Approval ------------------------------------------------------------------------------------
-- A therapist could approve themselves, or be approved and then swap in another licence.
create or replace function guard_therapist_approval()
returns trigger language plpgsql set search_path = public as $$
begin
  if current_user not in ('anon', 'authenticated') or is_admin() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.verification_status := 'pending';
    new.approved_at := null;
    return new;
  end if;
  new.id := old.id;
  new.profile_id := old.profile_id;
  if old.verification_status = 'rejected' and new.verification_status = 'pending' then
    new.approved_at := null; -- applying again
  elsif (new.license_number, new.license_body, new.credentials_url)
        is distinct from (old.license_number, old.license_body, old.credentials_url) then
    new.verification_status := 'pending';
    new.approved_at := null;
  else
    new.verification_status := old.verification_status;
    new.approved_at := old.approved_at;
  end if;
  return new;
end;
$$;
create trigger therapists_guard_approval before insert or update on therapists
  for each row execute function guard_therapist_approval();

create or replace function is_therapist_account()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'therapist');
$$;
drop policy "therapists: owner insert" on therapists;
create policy "therapists: owner insert" on therapists for insert
  with check (profile_id = auth.uid() and is_therapist_account());

-- 4. Slots -----------------------------------------------------------------------------------------
-- Holding and booking a slot is the server's job, and a slot somebody has taken cannot be reopened.
revoke insert, update on availability_slots from anon, authenticated;
grant insert (therapist_id, starts_at, ends_at) on availability_slots to authenticated;
drop policy "slots: owner manage update" on availability_slots;
drop policy "slots: owner manage delete" on availability_slots;
create policy "slots: owner removes open" on availability_slots for delete
  using (is_therapist_owner(therapist_id) and status = 'open');

-- 5. Bookings and payments ---------------------------------------------------------------------------
-- Both are only ever created by the Edge Functions. Straight from the browser, a client could make a
-- confirmed booking without paying, and a therapist could point a booking at any client and so read
-- that client's check-ins.
drop policy "bookings: client create" on bookings;
drop policy "bookings: party update" on bookings;
drop policy "payments: client create" on payments;
revoke insert, update, delete on bookings, payments from anon, authenticated;
grant update (status) on bookings to authenticated;

create or replace function slot_has_started(s_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from availability_slots where id = s_id and starts_at <= now());
$$;
create policy "bookings: party completes after start" on bookings for update
  using ((client_id = auth.uid() or is_therapist_owner(therapist_id))
         and status = 'confirmed' and slot_has_started(slot_id))
  with check (status = 'completed');
create policy "bookings: admin update" on bookings for update
  using (is_admin()) with check (is_admin());

-- 6. Sessions and clinical notes -------------------------------------------------------------------
drop policy "sessions: party update" on sessions; -- nothing in the app used it
revoke insert, update, delete on sessions from anon, authenticated;

-- Notes could be attached to any session, including another therapist's.
create or replace function is_session_therapist(s_id uuid, t_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from sessions s
    join bookings b on b.id = s.booking_id
    join therapists t on t.id = b.therapist_id
    where s.id = s_id and t.id = t_id and t.profile_id = auth.uid()
  );
$$;
drop policy "session_notes: therapist only" on session_notes;
create policy "session_notes: therapist only" on session_notes for all
  using (is_session_therapist(session_id, therapist_id))
  with check (is_session_therapist(session_id, therapist_id));

-- 7. What staff can read ----------------------------------------------------------------------------
-- The privacy policy says staff cannot read chats or health records. Now the database says so too.
drop policy "messages: party read" on messages;
create policy "messages: party read" on messages for select using (is_booking_party(booking_id));
drop policy "messages: group party read" on messages;
create policy "messages: group party read" on messages for select
  using (group_session_id is not null and (is_group_attendee(group_session_id) or is_group_session_owner(group_session_id)));
drop policy "check_ins: client owns" on check_ins;
create policy "check_ins: client or their therapist reads" on check_ins for select
  using (client_id = auth.uid() or is_client_of(client_id));

-- 8. Worksheets --------------------------------------------------------------------------------------
-- A therapist could send one to anybody, and a client could rewrite the therapist's question.
drop policy "worksheets: party read" on worksheets;
create policy "worksheets: party read" on worksheets for select
  using (client_id = auth.uid() or is_therapist_owner(therapist_id));
drop policy "worksheets: therapist assign" on worksheets;
create policy "worksheets: therapist assigns to own client" on worksheets for insert
  with check (is_therapist_owner(therapist_id) and is_client_of(client_id));
drop policy "worksheets: party update" on worksheets;
create policy "worksheets: client answers" on worksheets for update
  using (client_id = auth.uid()) with check (client_id = auth.uid());
revoke insert, update on worksheets from anon, authenticated;
grant insert (client_id, therapist_id, title, prompt) on worksheets to authenticated;
grant update (client_response, completed_at) on worksheets to authenticated;

-- 9. Reviews -----------------------------------------------------------------------------------------
-- Anyone could review any therapist. Now it takes a finished session with that therapist, and who
-- wrote it stays out of the public list.
drop policy "reviews: client create own" on reviews;
create policy "reviews: client reviews own finished session" on reviews for insert
  with check (client_id = auth.uid() and exists (
    select 1 from bookings b
    where b.id = reviews.booking_id and b.client_id = auth.uid()
      and b.therapist_id = reviews.therapist_id and b.status = 'completed'
  ));
revoke select on reviews from anon, authenticated;
grant select (id, booking_id, therapist_id, rating, comment, created_at) on reviews to anon, authenticated;

-- 10. Payouts ----------------------------------------------------------------------------------------
-- The balance was only checked in the browser.
revoke insert, update on payouts from anon, authenticated;
grant insert (therapist_id, amount_kes) on payouts to authenticated;
grant update (status, paid_at) on payouts to authenticated; -- admins only, by the 0008 policy

create or replace function guard_payout_request()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  available bigint;
begin
  perform 1 from therapists where id = new.therapist_id for update; -- one request at a time
  select coalesce((select sum(amount_kes) from bookings where therapist_id = new.therapist_id and status = 'completed'), 0)
       - coalesce((select sum(amount_kes) from payouts where therapist_id = new.therapist_id), 0)
    into available;
  if new.amount_kes < 1 or new.amount_kes > available then
    raise exception 'You can request up to KES % right now.', greatest(available, 0);
  end if;
  return new;
end;
$$;
create trigger payouts_guard_request before insert on payouts
  for each row execute function guard_payout_request();

-- 11. Group sessions ---------------------------------------------------------------------------------
-- The video link was in the public list, so anybody could walk into a therapy group. It now only
-- comes from join_group_session(), which also counts the seats.
revoke select, insert, update on group_sessions from anon, authenticated;
grant select (id, therapist_id, title, description, starts_at, ends_at, capacity, status, created_at)
  on group_sessions to anon, authenticated;
grant insert (therapist_id, title, description, starts_at, ends_at, capacity) on group_sessions to authenticated;
grant update (status) on group_sessions to authenticated;

create or replace function is_approved_therapist(t_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from therapists where id = t_id and profile_id = auth.uid() and verification_status = 'approved'
  );
$$;
drop policy "group_sessions: owner manage insert" on group_sessions;
create policy "group_sessions: approved therapist creates" on group_sessions for insert
  with check (is_approved_therapist(therapist_id));

drop policy "group_session_attendees: client join" on group_session_attendees;
revoke insert, update, delete on group_session_attendees from anon, authenticated;

-- Two people could take the last seat at the same moment: counting did not hold the session still.
create or replace function join_group_session(g_id uuid)
returns table (video_room_url text) language plpgsql security definer set search_path = public as $$
declare
  cap int;
  cnt int;
begin
  if auth.uid() is null then
    raise exception 'Please log in first.';
  end if;

  if not exists (select 1 from group_session_attendees a where a.group_session_id = g_id and a.client_id = auth.uid()) then
    select capacity into cap from group_sessions where id = g_id and status = 'scheduled' for update;
    if cap is null then
      raise exception 'This group session is not open for RSVPs.';
    end if;

    select count(*) into cnt from group_session_attendees where group_session_id = g_id;
    if cnt >= cap then
      raise exception 'This group session is full.';
    end if;

    insert into group_session_attendees (group_session_id, client_id) values (g_id, auth.uid())
    on conflict do nothing;
  end if;

  return query select gs.video_room_url from group_sessions gs where gs.id = g_id;
end;
$$;
revoke execute on function join_group_session(uuid) from public, anon;
grant execute on function join_group_session(uuid) to authenticated;

-- 12. The clean-up job is for the scheduler only ------------------------------------------------------
revoke execute on function expire_stale_bookings() from public, anon, authenticated;
