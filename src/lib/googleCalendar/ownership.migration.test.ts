import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  resolve(process.cwd(), "supabase/migrations/0088_google_event_ignores.sql"),
  "utf8",
);

describe("migracja własności i ignore", () => {
  it("klucz ignore rozróżnia połączenie Google i kasuje się razem z kontem", () => {
    expect(sql).toMatch(/primary key \(google_account_id, calendar_id, external_id\)/);
    expect(sql).toMatch(
      /google_account_id uuid not null references public\.google_accounts \(id\) on delete cascade/,
    );
    expect(sql).toMatch(/create unique index if not exists google_accounts_id_key/);
  });

  it("authenticated nie może pisać metadanych powiązania ani ignore", () => {
    expect(sql).toMatch(/revoke all on table public\.google_event_ignores from public, anon, authenticated/);
    expect(sql).toMatch(/revoke all on table public\.item_external_links from public, anon, authenticated/);
    expect(sql).toMatch(/create policy "no direct google event ignores"/);
    expect(sql).toMatch(/create policy "no direct item_external_links"/);
    expect(sql).toMatch(/for all using \(false\) with check \(false\)/);
    expect(sql).not.toMatch(/auth\.uid\(\) = user_id[\s\S]{0,80}item_external_links/);
  });

  it("ukrycie jest jedną funkcją security definer, bez kolejki Google", () => {
    expect(sql).toMatch(/function public\.hide_google_guest_event\(p_item_id uuid\)/);
    expect(sql).toMatch(/security definer/);
    expect(sql).toMatch(/set search_path = public/);
    expect(sql).toMatch(/auth\.uid\(\)/);
    expect(sql).toMatch(/insert into public\.google_event_ignores/);
    const insertAt = sql.indexOf("insert into public.google_event_ignores");
    const itemUpdateAt = sql.indexOf("update public.items");
    expect(insertAt).toBeGreaterThan(0);
    expect(itemUpdateAt).toBeGreaterThan(insertAt);
    expect(sql).not.toMatch(/google_sync_queue/);
    expect(sql).toMatch(/revoke all on function public\.hide_google_guest_event\(uuid\) from public, anon/);
    expect(sql).toMatch(/grant execute on function public\.hide_google_guest_event\(uuid\) to authenticated, service_role/);
    expect(sql).toMatch(/on conflict \(google_account_id, calendar_id, external_id\)/);
  });
});
