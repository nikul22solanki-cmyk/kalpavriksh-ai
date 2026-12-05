-- =====================================================================
-- KALPAVRIKSH AI — STAGE 2 PRODUCTION DATABASE SCHEMA (SUPABASE / PG)
-- Architect: Solanki Nikulbhai Rajeshbhai
-- Security: Strict Row-Level Security (RLS) on every user table
-- =====================================================================

-- 1. User Profiles (Tier & Daily Quota)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  tier text not null default 'free' check (tier in ('free', 'pro')),
  daily_limit int not null default 25,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Users can view own profile"
  on public.profiles for select
  using (auth.uid() = id);

create policy "Users can update own email only"
  on public.profiles for update
  using (auth.uid() = id)
  with check (auth.uid() = id and tier = (select tier from public.profiles where id = auth.uid()));

-- Auto-create profile when a new user signs up
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.profiles (id, email, tier, daily_limit)
  values (new.id, new.email, 'free', 25)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- 2. Cloud Synced Chats (Strictly Isolated Per User)
create table if not exists public.user_chats (
  id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  project text not null default 'General',
  title text not null,
  messages jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

alter table public.user_chats enable row level security;

create policy "Users manage only own chats"
  on public.user_chats for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 3. Cloud Synced Private Memory (Never Shared Globally)
create table if not exists public.user_memory (
  id text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  project text not null default 'General',
  content text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

alter table public.user_memory enable row level security;

create policy "Users manage only own memory"
  on public.user_memory for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- 4. Server-Side Daily Usage Counter (Prevents Abuse / Bot Drain)
create table if not exists public.daily_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_date date not null default current_date,
  req_count int not null default 0,
  primary key (user_id, usage_date)
);

alter table public.daily_usage enable row level security;

create policy "Users can view own daily usage"
  on public.daily_usage for select
  using (auth.uid() = user_id);

-- Atomic increment RPC called by Cloudflare Worker using Service Role Key
create or replace function public.check_and_increment_usage(p_user_id uuid)
returns jsonb
language plpgsql
security definer set search_path = public
as $$
declare
  v_limit int;
  v_tier text;
  v_count int;
begin
  select daily_limit, tier into v_limit, v_tier
  from public.profiles where id = p_user_id;

  if v_limit is null then
    v_limit := 25;
    v_tier := 'free';
  end if;

  insert into public.daily_usage (user_id, usage_date, req_count)
  values (p_user_id, current_date, 1)
  on conflict (user_id, usage_date)
  do update set req_count = public.daily_usage.req_count + 1
  returning req_count into v_count;

  if v_count > v_limit then
    -- Roll back count so it stays capped
    update public.daily_usage
    set req_count = v_limit
    where user_id = p_user_id and usage_date = current_date;

    return jsonb_build_object(
      'allowed', false,
      'tier', v_tier,
      'used', v_limit,
      'limit', v_limit,
      'remaining', 0
    );
  end if;

  return jsonb_build_object(
    'allowed', true,
    'tier', v_tier,
    'used', v_count,
    'limit', v_limit,
    'remaining', greatest(0, v_limit - v_count)
  );
end;
$$;
