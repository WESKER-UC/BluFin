-- Run this once in Supabase Dashboard -> SQL Editor

create table batches (
  id bigint generated always as identity primary key,
  name text not null,
  details text not null default '',
  origin text not null,
  stage int not null default 0,          -- 0 Harvested, 1 Processed, 2 Distributed, 3 Retailed
  created_by text not null,              -- Clerk user id
  record_hash text not null,             -- fingerprint stamped on the blockchain
  tx_hash text not null,
  created_at timestamptz not null default now()
);

create table steps (
  id bigint generated always as identity primary key,
  batch_id bigint not null references batches(id),
  stage int not null,
  role text not null,                    -- Farmer / Processor / Distributor / Retailer
  location text not null,
  note text not null default '',
  created_by text not null,
  record_hash text not null,
  tx_hash text not null,
  created_at timestamptz not null default now()
);

-- Anyone may read (public traceability); writes happen only via the Flask server key
alter table batches enable row level security;
alter table steps enable row level security;
create policy "public read batches" on batches for select using (true);
create policy "public read steps" on steps for select using (true);

-- Role verification requests: users ask, admins decide (via /admin).
-- No public read policy on purpose - only the Flask server key touches this table.
create table if not exists role_requests (
  id bigint generated always as identity primary key,
  user_id text not null,               -- Clerk user id
  email text not null default '',
  requested_role text not null,        -- farmer / processor / distributor / retailer
  note text not null default '',
  status text not null default 'pending',  -- pending / approved / rejected
  decided_by text,                     -- admin Clerk user id
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
alter table role_requests enable row level security;
