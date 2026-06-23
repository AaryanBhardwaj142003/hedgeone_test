-- =============================================================================
-- 04_item_masters.sql
-- User-defined masters for item types, units of measure, and categories
-- =============================================================================

create table if not exists public.item_type_masters (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  code text not null,
  name text not null,
  is_system boolean not null default false,
  created_at timestamptz not null default now(),
  constraint uq_item_type_masters_org_code unique (organization_id, code),
  constraint uq_item_type_masters_org_name unique (organization_id, name)
);

create index if not exists idx_item_type_masters_org
  on public.item_type_masters(organization_id);

create table if not exists public.unit_of_measure_masters (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  code text not null,
  name text not null,
  is_system boolean not null default false,
  created_at timestamptz not null default now(),
  constraint uq_uom_masters_org_code unique (organization_id, code),
  constraint uq_uom_masters_org_name unique (organization_id, name)
);

create index if not exists idx_uom_masters_org
  on public.unit_of_measure_masters(organization_id);

create table if not exists public.item_category_masters (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  constraint uq_item_category_masters_org_name unique (organization_id, name)
);

create index if not exists idx_item_category_masters_org
  on public.item_category_masters(organization_id);

alter table public.item_type_masters enable row level security;
alter table public.unit_of_measure_masters enable row level security;
alter table public.item_category_masters enable row level security;

drop policy if exists item_type_masters_read on public.item_type_masters;
create policy item_type_masters_read
  on public.item_type_masters for select
  to authenticated
  using (true);

drop policy if exists item_type_masters_write on public.item_type_masters;
create policy item_type_masters_write
  on public.item_type_masters for insert
  to authenticated
  with check (true);

drop policy if exists uom_masters_read on public.unit_of_measure_masters;
create policy uom_masters_read
  on public.unit_of_measure_masters for select
  to authenticated
  using (true);

drop policy if exists uom_masters_write on public.unit_of_measure_masters;
create policy uom_masters_write
  on public.unit_of_measure_masters for insert
  to authenticated
  with check (true);

drop policy if exists item_category_masters_read on public.item_category_masters;
create policy item_category_masters_read
  on public.item_category_masters for select
  to authenticated
  using (true);

drop policy if exists item_category_masters_write on public.item_category_masters;
create policy item_category_masters_write
  on public.item_category_masters for insert
  to authenticated
  with check (true);
