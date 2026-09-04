-- Apply in the Supabase SQL editor, or copy into a generated migration after
-- running `supabase init` and `supabase migration new lumora_streaming`.

create table if not exists public.torrent_catalogs (
  info_hash text primary key check (info_hash ~ '^[a-f0-9]{40}$'),
  name text not null,
  total_size bigint not null default 0 check (total_size >= 0),
  metadata jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

create table if not exists public.stream_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id text not null,
  info_hash text not null check (info_hash ~ '^[a-f0-9]{40}$'),
  file_name text not null,
  position_seconds double precision not null default 0 check (position_seconds >= 0),
  started_at timestamptz not null default timezone('utc', now()),
  last_watched_at timestamptz not null default timezone('utc', now()),
  unique (user_id, info_hash, file_name)
);

create index if not exists stream_history_user_recent_idx
  on public.stream_history (user_id, last_watched_at desc);
create index if not exists stream_history_info_hash_idx
  on public.stream_history (info_hash);

alter table public.torrent_catalogs enable row level security;
alter table public.stream_history enable row level security;

revoke all on table public.torrent_catalogs from anon, authenticated;
revoke all on table public.stream_history from anon, authenticated;
grant select on table public.torrent_catalogs to authenticated;
grant select, insert, update, delete on table public.stream_history to authenticated;

drop policy if exists "Authenticated users read torrent catalog" on public.torrent_catalogs;
create policy "Authenticated users read torrent catalog"
  on public.torrent_catalogs for select
  to authenticated
  using (true);

drop policy if exists "Users read own stream history" on public.stream_history;
create policy "Users read own stream history"
  on public.stream_history for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users insert own stream history" on public.stream_history;
create policy "Users insert own stream history"
  on public.stream_history for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users update own stream history" on public.stream_history;
create policy "Users update own stream history"
  on public.stream_history for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users delete own stream history" on public.stream_history;
create policy "Users delete own stream history"
  on public.stream_history for delete
  to authenticated
  using ((select auth.uid()) = user_id);
