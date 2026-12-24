-- 株ラボ：銘柄の健康診断の取得結果（関数 stock-health だけが読み書き。画面からは読まない）
create table if not exists public.st_health_cache (
  key text primary key,
  data jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table public.st_health_cache enable row level security;
comment on table public.st_health_cache is '株ラボ：銘柄の健康診断の取得結果（関数 stock-health だけが読み書き）';
grant select, insert, update, delete on public.st_health_cache to service_role;
