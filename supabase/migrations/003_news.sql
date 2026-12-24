-- 株ラボ：持ち株ニュースの朝まとめ（関数 stock-news が毎朝書く。本人は読むだけ）
create table if not exists public.st_news (
  user_id uuid not null references auth.users(id) on delete cascade,
  d date not null,
  built_at timestamptz not null default now(),
  data jsonb not null,
  primary key (user_id, d)
);
alter table public.st_news enable row level security;
create policy "st_news own select" on public.st_news for select to authenticated using ((select auth.uid()) = user_id);
comment on table public.st_news is '株ラボ：持ち株ニュースの朝まとめ（1日1行、30日分）。書き込みは関数 stock-news からだけ';
grant select, insert, update, delete on public.st_news to service_role;
grant select on public.st_news to authenticated;
