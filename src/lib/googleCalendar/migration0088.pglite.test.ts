import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/0088_google_event_ignores.sql"),
  "utf8",
);

const USER = "11111111-1111-4111-8111-111111111111";

async function pre0088Database(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    -- PGlite nie ma pgcrypto. Supabase ma gen_random_uuid() w pg_catalog.
    -- Shim pozwala wykonać ten sam plik migracji, w tej samej kolejności.
    create or replace function public.gen_random_uuid()
    returns uuid
    language sql
    volatile
    as $$
      select (
        substr(md5(random()::text || clock_timestamp()::text), 1, 8) || '-' ||
        substr(md5(random()::text || clock_timestamp()::text), 1, 4) || '-' ||
        '4' || substr(md5(random()::text), 1, 3) || '-' ||
        '8' || substr(md5(random()::text), 1, 3) || '-' ||
        substr(md5(random()::text || clock_timestamp()::text), 1, 12)
      )::uuid
    $$;
    create schema if not exists auth;
    create table auth.users (id uuid primary key);
    do $$ begin
      create role anon;
    exception when duplicate_object then null;
    end $$;
    do $$ begin
      create role authenticated;
    exception when duplicate_object then null;
    end $$;
    do $$ begin
      create role service_role;
    exception when duplicate_object then null;
    end $$;
    create table public.google_accounts (
      user_id uuid primary key references auth.users (id) on delete cascade,
      google_email text not null default '',
      refresh_token_encrypted text not null,
      access_token text,
      access_token_expires_at timestamptz,
      scopes text[] not null default '{}',
      connected_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table public.items (
      id uuid primary key,
      user_id uuid not null references auth.users (id) on delete cascade,
      deleted_at timestamptz,
      deleted_by uuid,
      updated_at timestamptz not null default now()
    );
    create table public.item_external_links (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references auth.users (id) on delete cascade,
      item_id uuid not null references public.items (id) on delete cascade,
      provider text not null,
      external_id text not null,
      external_calendar_id text,
      origin text,
      unique (user_id, item_id, provider)
    );
  `);
  return db;
}

describe("migracja 0088 na istniejącym koncie bez id", () => {
  it("nadaje id istniejącemu wierszowi, zostawia NOT NULL i UNIQUE, a pusta baza też przechodzi", async () => {
    const db = await pre0088Database();
    await db.exec(`
      insert into auth.users (id) values ('${USER}');
      insert into public.google_accounts (user_id, google_email, refresh_token_encrypted)
      values ('${USER}', 'old@example.com', 'refresh');
      insert into public.items (id, user_id)
      values
        ('22222222-2222-4222-8222-222222222222', '${USER}'),
        ('44444444-4444-4444-8444-444444444444', '${USER}');
      insert into public.item_external_links (user_id, item_id, provider, external_id, origin)
      values
        ('${USER}', '22222222-2222-4222-8222-222222222222', 'google_calendar', 'g-imported', 'google'),
        ('${USER}', '44444444-4444-4444-8444-444444444444', 'google_calendar', 'dodoabc', 'dodo');
    `);
    const before = await db.query<{ column_name: string }>(
      `select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'google_accounts' and column_name = 'id'`,
    );
    expect(before.rows).toHaveLength(0);

    await db.exec(migration);

    const account = await db.query<{ id: string }>(
      `select id::text as id from public.google_accounts where user_id = '${USER}'`,
    );
    expect(account.rows).toHaveLength(1);
    expect(account.rows[0]?.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const column = await db.query<{ is_nullable: string; column_default: string | null }>(
      `select is_nullable, column_default
       from information_schema.columns
       where table_schema = 'public' and table_name = 'google_accounts' and column_name = 'id'`,
    );
    expect(column.rows[0]?.is_nullable).toBe("NO");
    expect(column.rows[0]?.column_default ?? "").toContain("gen_random_uuid()");

    const unique = await db.query<{ indexdef: string }>(
      `select indexdef from pg_indexes
       where schemaname = 'public' and indexname = 'google_accounts_id_key'`,
    );
    expect(unique.rows[0]?.indexdef ?? "").toMatch(/UNIQUE/i);

    const links = await db.query<{ external_id: string; ownership_kind: string | null; google_account_id: string | null }>(
      `select external_id, ownership_kind, google_account_id::text as google_account_id
       from public.item_external_links
       order by external_id`,
    );
    expect(links.rows).toEqual([
      { external_id: "dodoabc", ownership_kind: "dodo-origin", google_account_id: null },
      { external_id: "g-imported", ownership_kind: null, google_account_id: null },
    ]);

    const secondUser = "33333333-3333-4333-8333-333333333333";
    await db.exec(`insert into auth.users (id) values ('${secondUser}')`);
    await db.exec(`
      insert into public.google_accounts (user_id, google_email, refresh_token_encrypted)
      values ('${secondUser}', 'new@example.com', 'refresh')
    `);
    const fresh = await db.query<{ id: string }>(
      `select id::text as id from public.google_accounts where user_id = '${secondUser}'`,
    );
    expect(fresh.rows[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(fresh.rows[0]?.id).not.toBe(account.rows[0]?.id);
    await db.close();

    const empty = await pre0088Database();
    await empty.exec(migration);
    const emptyCount = await empty.query<{ n: string }>(`select count(*)::text as n from public.google_accounts`);
    expect(emptyCount.rows[0]?.n).toBe("0");
    await empty.exec(`
      insert into auth.users (id) values ('${USER}');
      insert into public.google_accounts (user_id, google_email, refresh_token_encrypted)
      values ('${USER}', 'empty@example.com', 'refresh');
    `);
    const born = await empty.query<{ id: string | null }>(
      `select id::text as id from public.google_accounts`,
    );
    expect(born.rows[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    await empty.close();
  }, 20_000);
});
