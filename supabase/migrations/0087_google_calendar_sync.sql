-- Powrót synchronizacji Kalendarza Google.
-- Nie kasuje pozycji (items) i nie odtwarza grupy GOOGLE.
-- Cron w bazie nie jest włączany: funkcja sama odmawia pracy, dopóki
-- użytkownik nie przejdzie czystego przebiegu (google_sync_state.cron_enabled).
--
-- Stare google_accounts nie mają bezpiecznej migracji tokenów:
-- access_token był plaintextem (ya29…), refresh_token szyfrem AES
-- pod skasowanym kluczem hex, w innym układzie niż iv.ciphertext.
-- Nie szyfrujemy ich w SQL. Unieważniamy połączenie i wymuszamy nowy OAuth.
-- Zostają: items, item_external_links, google_sync_settings.
-- Znikają: google_accounts, google_oauth_states, google_sync_state, google_sync_queue.

alter table public.item_external_links
  add column if not exists ical_uid text,
  add column if not exists origin text,
  add column if not exists recurrence_hold text;

alter table public.item_external_links
  drop constraint if exists item_external_links_origin_check;

alter table public.item_external_links
  add constraint item_external_links_origin_check
  check (origin is null or origin in ('dodo', 'google'));

alter table public.item_external_links
  drop constraint if exists item_external_links_hold_check;

alter table public.item_external_links
  add constraint item_external_links_hold_check
  check (recurrence_hold is null or recurrence_hold in ('next-only'));

alter table public.google_sync_state
  add column if not exists sync_lock_until timestamptz,
  add column if not exists sync_lock_run uuid,
  add column if not exists page_token text,
  add column if not exists full_sync_time_min timestamptz,
  add column if not exists full_sync_time_max timestamptz,
  add column if not exists cron_enabled boolean not null default false,
  add column if not exists initial_import_done boolean not null default false,
  add column if not exists verify_passed boolean not null default false,
  add column if not exists last_run_created_items integer,
  add column if not exists last_run_created_events integer,
  add column if not exists last_run_updated integer,
  add column if not exists last_run_skipped integer,
  add column if not exists last_run_stop text,
  add column if not exists watch_token text;

-- Klient nie czyta tokenów ani stanu synca. Zostaje service role (Edge Functions).
revoke all on table public.google_accounts from public, anon, authenticated;
revoke all on table public.google_sync_state from public, anon, authenticated;
revoke all on table public.google_sync_settings from public, anon, authenticated;
revoke all on table public.google_sync_queue from public, anon, authenticated;
revoke all on table public.google_oauth_states from public, anon, authenticated;
revoke all on table public.item_external_links from public, anon, authenticated;

-- Unieważnienie starych połączeń. Tokeny znikają w całości, nie są przepisywane.
delete from public.google_oauth_states;
delete from public.google_sync_queue;
delete from public.google_sync_state;
delete from public.google_accounts;

create table if not exists public.google_sync_journal (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  run_id uuid not null,
  kind text not null check (kind in ('item', 'event')),
  item_id uuid,
  external_id text,
  created_at timestamptz not null default now()
);

create index if not exists google_sync_journal_run_idx
  on public.google_sync_journal (user_id, run_id);

alter table public.google_sync_journal enable row level security;

drop policy if exists "no direct google journal" on public.google_sync_journal;
create policy "no direct google journal" on public.google_sync_journal
  for all using (false) with check (false);

grant all on public.google_sync_journal to service_role;
revoke all on table public.google_sync_journal from anon, authenticated;

-- Jedna sesja synca na użytkownika. Drugi przebieg wychodzi od razu.
create or replace function public.google_sync_acquire_lock(p_user uuid, p_run uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  n int;
begin
  insert into public.google_sync_state as s (user_id, sync_lock_until, sync_lock_run, updated_at)
  values (p_user, now() + interval '2 minutes', p_run, now())
  on conflict (user_id) do update
    set sync_lock_until = excluded.sync_lock_until,
        sync_lock_run = excluded.sync_lock_run,
        updated_at = now()
    where s.sync_lock_until is null
       or s.sync_lock_until < now()
       or s.sync_lock_run = excluded.sync_lock_run;
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

revoke all on function public.google_sync_acquire_lock(uuid, uuid) from public;
revoke all on function public.google_sync_acquire_lock(uuid, uuid) from anon;
revoke all on function public.google_sync_acquire_lock(uuid, uuid) from authenticated;
grant execute on function public.google_sync_acquire_lock(uuid, uuid) to service_role;
