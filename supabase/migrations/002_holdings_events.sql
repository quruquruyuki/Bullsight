-- 株ラボ：持ち株・投資信託（本人が入力）と、配当・決算の取得結果のキャッシュ（持ち株カレンダー用）
create table if not exists public.st_holdings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  market text not null check (market in ('JP','US')),
  kind text not null default 'stock' check (kind in ('stock','fund')),
  symbol text not null default '',
  name text,
  qty double precision,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists st_holdings_user on public.st_holdings(user_id);
alter table public.st_holdings enable row level security;
create policy "st_holdings own select" on public.st_holdings for select to authenticated using ((select auth.uid()) = user_id);
comment on table public.st_holdings is '株ラボ：持ち株・投資信託（カレンダー用）。書き込みは関数 stock-events からだけ';

create table if not exists public.st_ev_cache (
  key text primary key,
  data jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table public.st_ev_cache enable row level security;
comment on table public.st_ev_cache is '株ラボ：配当・決算の取得結果（関数 stock-events だけが読み書き）';

grant select, insert, update, delete on public.st_holdings, public.st_ev_cache to service_role;
grant select on public.st_holdings to authenticated;
