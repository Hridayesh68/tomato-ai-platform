-- Tomato AI Platform: Supabase Postgres + pgvector schema
-- Run this in Supabase SQL Editor.

create extension if not exists vector;
create extension if not exists pgcrypto;

-- 1. Teams & API Keys (Control Plane)
create table if not exists teams (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  routing_policy text not null default 'cheapest' check (routing_policy in ('cheapest', 'fastest', 'best_quality')),
  rpm_limit integer not null default 60,
  budget_inr numeric(12, 4) not null default 500.0000,
  spent_inr numeric(12, 6) not null default 0.000000,
  token_budget bigint not null default 5000000,
  tokens_used bigint not null default 0,
  blocked_topics text[] not null default '{}',
  cache_enabled boolean not null default true,
  cache_threshold real not null default 0.90,
  cache_ttl_seconds integer not null default 3600,
  shadow_enabled boolean not null default false,
  shadow_provider text,
  created_at timestamptz not null default now()
);

create table if not exists api_keys (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references teams(id) on delete cascade,
  key_hash text not null unique,
  key_prefix text not null,
  label text not null default 'default',
  rpm_override integer,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_api_keys_hash on api_keys(key_hash);

-- 2. Semantic Cache (pgvector, isolated per team)
create table if not exists semantic_cache (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references teams(id) on delete cascade,
  model_policy text not null,
  prompt_text text not null,
  embedding vector(768) not null,
  response_json jsonb not null,
  hits integer not null default 0,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_semantic_cache_team_exp on semantic_cache(team_id, expires_at);

-- 3. Async Traces (Observability)
create table if not exists traces (
  id uuid primary key default gen_random_uuid(),
  request_id text not null,
  team_id uuid references teams(id) on delete set null,
  team_name text,
  route text not null,
  requested_model text not null,
  resolved_provider text,
  resolved_model text,
  routing_policy text,
  status_code integer not null,
  error_message text,
  prompt_tokens integer not null default 0,
  completion_tokens integer not null default 0,
  total_tokens integer not null default 0,
  cost_inr numeric(12, 6) not null default 0,
  latency_ms integer not null default 0,
  gateway_overhead_ms integer not null default 0,
  cache_hit boolean not null default false,
  fallback_used boolean not null default false,
  pii_redacted boolean not null default false,
  schema_repaired boolean not null default false,
  is_shadow boolean not null default false,
  redacted_prompt_preview text,
  created_at timestamptz not null default now()
);

create index if not exists idx_traces_created_at on traces(created_at desc);
create index if not exists idx_traces_team_created on traces(team_id, created_at desc);

-- 4. Prompt Registry & Evals
create table if not exists prompts (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  description text,
  live_version integer not null default 1,
  created_at timestamptz not null default now()
);

create table if not exists prompt_versions (
  id uuid primary key default gen_random_uuid(),
  prompt_id uuid not null references prompts(id) on delete cascade,
  version integer not null,
  template text not null,
  variables text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique(prompt_id, version)
);

create table if not exists eval_datasets (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  items jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists eval_runs (
  id uuid primary key default gen_random_uuid(),
  prompt_slug text not null,
  dataset_id uuid references eval_datasets(id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed')),
  config jsonb not null default '{}'::jsonb,
  results jsonb not null default '[]'::jsonb,
  summary jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

-- 5. Reference App: Mock Orders DB for Tomato Refund Agent
create table if not exists mock_orders (
  order_id text primary key,
  customer_name text not null,
  customer_phone text not null,
  customer_email text not null,
  item_summary text not null,
  amount_inr numeric(10, 2) not null,
  status text not null check (status in ('delivered', 'cancelled', 'delayed', 'refunded', 'disputed')),
  delivery_delay_mins integer not null default 0,
  refund_amount_inr numeric(10, 2) not null default 0,
  refund_reason text,
  created_at timestamptz not null default now()
);

insert into mock_orders (order_id, customer_name, customer_phone, customer_email, item_summary, amount_inr, status, delivery_delay_mins)
values
  ('TOM-1001', 'Aarav Sharma', '+91-9876543210', 'aarav@example.com', '2x Butter Chicken, 4x Garlic Naan', 840.00, 'delayed', 65),
  ('TOM-1002', 'Priya Nair', '+91-9123456789', 'priya@example.com', '1x Veg Biryani, 1x Raita (missing item)', 420.00, 'delivered', 10),
  ('TOM-1003', 'Rohan Verma', '+91-9988776655', 'rohan@example.com', '3x Margherita Pizza', 1290.00, 'cancelled', 0),
  ('TOM-1004', 'Sneha Iyer', '+91-9811223344', 'sneha@example.com', '1x Paneer Tikka Bowl', 350.00, 'refunded', 0)
on conflict (order_id) do nothing;
