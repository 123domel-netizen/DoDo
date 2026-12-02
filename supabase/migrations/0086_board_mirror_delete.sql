-- Usunięcie komentarza w temacie Tablicy ma skasować lustrzaną adnotację w kanale.
-- Trigger INSERT (0085) nie obsługiwał UPDATE deleted_at.

create or replace function public.board_mirror_topic_comment_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op <> 'UPDATE' then
    return new;
  end if;
  if old.deleted_at is not null or new.deleted_at is null then
    return new;
  end if;
  -- Nie ruszaj samych luster (uniknij rekurencji).
  if coalesce(new.payload, '{}'::jsonb) ? 'boardMirror' then
    return new;
  end if;
  if not exists (
    select 1 from public.conversations c
    where c.id = new.conversation_id and c.kind = 'board_topic'
  ) then
    return new;
  end if;

  update public.messages m
  set
    deleted_at = new.deleted_at,
    deleted_by = coalesce(new.deleted_by, m.deleted_by)
  where m.deleted_at is null
    and m.payload #>> '{boardMirror,sourceMessageId}' = new.id::text;

  return new;
end;
$$;

drop trigger if exists board_mirror_topic_comment_deleted_trg on public.messages;
create trigger board_mirror_topic_comment_deleted_trg
  after update of deleted_at on public.messages
  for each row
  execute function public.board_mirror_topic_comment_deleted();

-- Komentarze już usunięte w temacie, których lustro w kanale nadal żyje.
update public.messages as mirror
set
  deleted_at = src.deleted_at,
  deleted_by = coalesce(src.deleted_by, mirror.deleted_by)
from public.messages as src
where src.deleted_at is not null
  and mirror.deleted_at is null
  and mirror.payload #>> '{boardMirror,sourceMessageId}' = src.id::text;
