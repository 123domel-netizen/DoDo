-- Własność wydarzenia Google i trwałe ukrycie zaproszenia.
-- google_accounts.id to identyfikator konkretnego połączenia Google.
-- user_id zostaje kluczem głównym konta (jedno połączenie na użytkownika DoDo).
-- Ignorowane wydarzenia należą do połączenia, nie do samego user_id.
-- Usunięcie wiersza google_accounts kasuje jego ignore (ON DELETE CASCADE).

alter table public.google_accounts
  add column if not exists id uuid;

update public.google_accounts
set id = gen_random_uuid()
where id is null;

alter table public.google_accounts
  alter column id set default gen_random_uuid(),
  alter column id set not null;

create unique index if not exists google_accounts_id_key
  on public.google_accounts (id);

alter table public.item_external_links
  add column if not exists google_account_id uuid references public.google_accounts (id) on delete set null,
  add column if not exists organizer_self boolean,
  add column if not exists ownership_kind text,
  add column if not exists attendee_response_status text,
  add column if not exists hidden_at timestamptz;

alter table public.item_external_links
  drop constraint if exists item_external_links_ownership_kind_check;

alter table public.item_external_links
  add constraint item_external_links_ownership_kind_check
  check (ownership_kind is null or ownership_kind in ('owner', 'guest', 'dodo-origin'));

-- Istniejące wydarzenia DoDo mają wiarygodne pochodzenie po id. Importy Google bez
-- odpowiedzi organizatora zostają bez rodzaju: push jest wtedy fail closed.
update public.item_external_links
set ownership_kind = 'dodo-origin'
where provider = 'google_calendar'
  and ownership_kind is null
  and (origin = 'dodo' or external_id like 'dodo%');

create table if not exists public.google_event_ignores (
  google_account_id uuid not null references public.google_accounts (id) on delete cascade,
  calendar_id text not null,
  external_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  hidden_at timestamptz not null default now(),
  primary key (google_account_id, calendar_id, external_id)
);

create index if not exists google_event_ignores_user_idx
  on public.google_event_ignores (user_id);

alter table public.google_event_ignores enable row level security;

drop policy if exists "no direct google event ignores" on public.google_event_ignores;
create policy "no direct google event ignores" on public.google_event_ignores
  for all using (false) with check (false);

drop policy if exists "own item_external_links" on public.item_external_links;
drop policy if exists "no direct item_external_links" on public.item_external_links;
create policy "no direct item_external_links" on public.item_external_links
  for all using (false) with check (false);

grant all on public.google_event_ignores to service_role;
grant all on public.item_external_links to service_role;
revoke all on table public.google_event_ignores from public, anon, authenticated;
revoke all on table public.item_external_links from public, anon, authenticated;

-- Jedna transakcja: ignore, potem tombstone lokalnej kopii. Bez kolejki Google.
create or replace function public.hide_google_guest_event(p_item_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  link_account uuid;
  link_calendar text;
  link_external text;
  link_kind text;
  already timestamptz;
  now_ts timestamptz := now();
begin
  if uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_item_id is null then
    raise exception 'item_required';
  end if;

  select l.google_account_id, l.external_calendar_id, l.external_id, l.ownership_kind, i.deleted_at
    into link_account, link_calendar, link_external, link_kind, already
  from public.item_external_links l
  join public.items i on i.id = l.item_id and i.user_id = uid
  where l.user_id = uid
    and l.item_id = p_item_id
    and l.provider = 'google_calendar'
  for update of l, i;

  if link_external is null then
    raise exception 'link_not_found';
  end if;
  if link_kind is distinct from 'guest' then
    raise exception 'not_guest';
  end if;
  if link_account is null then
    raise exception 'ownership_unknown';
  end if;

  insert into public.google_event_ignores (
    google_account_id, calendar_id, external_id, user_id, hidden_at
  ) values (
    link_account,
    coalesce(link_calendar, 'primary'),
    link_external,
    uid,
    now_ts
  )
  on conflict (google_account_id, calendar_id, external_id)
  do update set hidden_at = public.google_event_ignores.hidden_at;

  update public.items
  set deleted_at = coalesce(deleted_at, now_ts),
      deleted_by = coalesce(deleted_by, uid),
      updated_at = now_ts
  where id = p_item_id
    and user_id = uid;

  update public.item_external_links
  set hidden_at = coalesce(hidden_at, now_ts),
      updated_at = now_ts
  where user_id = uid
    and item_id = p_item_id
    and provider = 'google_calendar';

  return jsonb_build_object(
    'ok', true,
    'idempotent', already is not null,
    'queued', false,
    'googleMutation', null
  );
end;
$$;

revoke all on function public.hide_google_guest_event(uuid) from public, anon;
grant execute on function public.hide_google_guest_event(uuid) to authenticated, service_role;
