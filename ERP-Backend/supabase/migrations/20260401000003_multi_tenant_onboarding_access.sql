-- =============================================================================
-- 03_multi_tenant_onboarding_access.sql
-- Run order: 3 of 3
-- Multi-tenant org model, onboarding wizard, invitations, permissions
-- =============================================================================

-- --- multi_tenant ---
-- Multi-tenant: organizations, org-scoped data, sequences, and stock functions.

-- Multi-tenant core: organizations, membership, module roles, invitations, platform admins.

-- =============================================================================
-- Enums
-- =============================================================================

do $$ begin
  create type public.membership_role as enum ('owner', 'admin', 'member');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type public.erp_module_role as enum (
    'erp_admin', 'accountant', 'store', 'production', 'sales'
  );
exception when duplicate_object then null;
end $$;

-- =============================================================================
-- organizations
-- =============================================================================

create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  status text not null default 'active'
    check (status in ('active', 'suspended', 'inactive')),
  subscription_plan text not null default 'free',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_organizations_status on public.organizations(status);
create index if not exists idx_organizations_created_at on public.organizations(created_at desc);

-- =============================================================================
-- organization_users (org hierarchy membership)
-- =============================================================================

create table if not exists public.organization_users (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  membership_role public.membership_role not null default 'member',
  created_at timestamptz not null default now(),
  constraint uq_organization_users_org_user unique (organization_id, user_id)
);

create index if not exists idx_organization_users_user on public.organization_users(user_id);
create index if not exists idx_organization_users_org on public.organization_users(organization_id);

-- =============================================================================
-- organization_user_roles (ERP module permissions per org)
-- =============================================================================

create table if not exists public.organization_user_roles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  role public.erp_module_role not null,
  created_at timestamptz not null default now(),
  constraint uq_organization_user_roles unique (organization_id, user_id, role)
);

create index if not exists idx_organization_user_roles_user on public.organization_user_roles(user_id);
create index if not exists idx_organization_user_roles_org on public.organization_user_roles(organization_id);

-- =============================================================================
-- invitations
-- =============================================================================

create table if not exists public.invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  email text not null,
  membership_role public.membership_role not null default 'member',
  module_roles public.erp_module_role[] not null default '{}',
  token text not null unique,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  invited_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_invitations_org on public.invitations(organization_id);
create index if not exists idx_invitations_email on public.invitations(lower(email));

-- =============================================================================
-- platform_admins (LEJER staff — cross-org access)
-- =============================================================================

create table if not exists public.platform_admins (
  user_id uuid primary key references public.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- =============================================================================
-- Helper functions
-- =============================================================================

create or replace function public.user_organization_ids(p_user_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select organization_id
  from public.organization_users
  where user_id = p_user_id;
$$;

create or replace function public.is_platform_admin(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.platform_admins where user_id = p_user_id
  );
$$;


-- Add nullable organization_id to all business tables (backfilled in next migration).

do $$
declare
  r record;
  excluded_tables text[] := array[
    'users',
    'hsn_codes',
    'organizations',
    'organization_users',
    'organization_user_roles',
    'invitations',
    'platform_admins'
  ];
begin
  for r in
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_type = 'BASE TABLE'
      and table_name <> all(excluded_tables)
    order by table_name
  loop
    execute format(
      'alter table public.%I add column if not exists organization_id uuid',
      r.table_name
    );
  end loop;
end;
$$;


-- Default organization, backfill organization_id, migrate user roles to org tables.

-- =============================================================================
-- Default organization
-- =============================================================================

insert into public.organizations (id, name, slug, status, subscription_plan)
values (
  '00000000-0000-4000-8000-000000000001'::uuid,
  'LEJER Internal',
  'lejer-internal',
  'active',
  'free'
)
on conflict (slug) do nothing;

-- =============================================================================
-- Backfill organization_id on all business tables
-- =============================================================================

do $$
declare
  r record;
  v_org_id uuid := '00000000-0000-4000-8000-000000000001'::uuid;
  excluded_tables text[] := array[
    'users',
    'hsn_codes',
    'organizations',
    'organization_users',
    'organization_user_roles',
    'invitations',
    'platform_admins'
  ];
begin
  for r in
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_type = 'BASE TABLE'
      and table_name <> all(excluded_tables)
    order by table_name
  loop
    execute format(
      'update public.%I set organization_id = $1 where organization_id is null',
      r.table_name
    ) using v_org_id;
  end loop;
end;
$$;

-- =============================================================================
-- Migrate existing users into default org
-- =============================================================================

do $$
declare
  v_org_id uuid := '00000000-0000-4000-8000-000000000001'::uuid;
  u record;
  v_is_first boolean := true;
  v_module_role public.erp_module_role;
begin
  for u in
    select id, role
    from public.users
    order by created_at asc, id asc
  loop
    insert into public.organization_users (organization_id, user_id, membership_role)
    values (
      v_org_id,
      u.id,
      case when v_is_first then 'owner'::public.membership_role else 'member'::public.membership_role end
    )
    on conflict (organization_id, user_id) do nothing;

    v_module_role := case u.role::text
      when 'admin' then 'erp_admin'::public.erp_module_role
      when 'accountant' then 'accountant'::public.erp_module_role
      when 'store' then 'store'::public.erp_module_role
      when 'production' then 'production'::public.erp_module_role
      when 'sales' then 'sales'::public.erp_module_role
      else 'sales'::public.erp_module_role
    end;

    insert into public.organization_user_roles (organization_id, user_id, role)
    values (v_org_id, u.id, v_module_role)
    on conflict (organization_id, user_id, role) do nothing;

    v_is_first := false;
  end loop;
end;
$$;

-- =============================================================================
-- Update ensure_app_user: create profile without forcing role (org roles separate)
-- =============================================================================

create or replace function public.ensure_app_user(p_auth_id uuid, p_email text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  insert into public.users (auth_id, email, role)
  values (p_auth_id, p_email, 'sales'::public.app_role)
  on conflict (auth_id) do nothing;

  select id into v_id from public.users where auth_id = p_auth_id;
  return v_id;
end;
$$;


-- NOT NULL, FKs, org indexes, inventory_balances composite PK.

-- =============================================================================
-- inventory_balances: change PK to (organization_id, item_id)
-- =============================================================================

alter table public.inventory_balances drop constraint if exists inventory_balances_pkey;

alter table public.inventory_balances
  alter column organization_id set not null;

alter table public.inventory_balances
  add constraint inventory_balances_pkey primary key (organization_id, item_id);

-- =============================================================================
-- NOT NULL + FK on all other business tables
-- =============================================================================

do $$
declare
  r record;
  excluded_tables text[] := array[
    'users',
    'hsn_codes',
    'organizations',
    'organization_users',
    'organization_user_roles',
    'invitations',
    'platform_admins',
    'inventory_balances'
  ];
begin
  for r in
    select table_name
    from information_schema.tables
    where table_schema = 'public'
      and table_type = 'BASE TABLE'
      and table_name <> all(excluded_tables)
    order by table_name
  loop
    execute format(
      'alter table public.%I alter column organization_id set not null',
      r.table_name
    );

    if not exists (
      select 1
      from pg_constraint c
      join pg_class t on c.conrelid = t.oid
      join pg_namespace n on t.relnamespace = n.oid
      where n.nspname = 'public'
        and t.relname = r.table_name
        and c.conname = r.table_name || '_organization_id_fkey'
    ) then
      execute format(
        'alter table public.%I add constraint %I foreign key (organization_id) references public.organizations(id)',
        r.table_name,
        r.table_name || '_organization_id_fkey'
      );
    end if;

    execute format(
      'create index if not exists idx_%s_org on public.%I (organization_id)',
      r.table_name,
      r.table_name
    );
  end loop;
end;
$$;

-- Hot-path composite indexes
create index if not exists idx_sales_orders_org_created
  on public.sales_orders (organization_id, created_at desc);

create index if not exists idx_purchase_orders_org_created
  on public.purchase_orders (organization_id, created_at desc);

create index if not exists idx_dispatch_sales_invoices_org_created
  on public.dispatch_sales_invoices (organization_id, created_at desc);

create index if not exists idx_work_orders_org_created
  on public.work_orders (organization_id, created_at desc);

create index if not exists idx_stock_entries_org_created
  on public.stock_entries (organization_id, created_at desc);


-- Rebuild global unique indexes as organization-scoped.

-- items.sku
alter table public.items drop constraint if exists items_sku_key;
create unique index if not exists ux_items_org_sku on public.items (organization_id, sku);

-- employees.employee_code
alter table public.employees drop constraint if exists employees_employee_code_key;
create unique index if not exists ux_employees_org_code on public.employees (organization_id, employee_code);

-- customers GST
drop index if exists public.uq_customers_gst_number;
create unique index if not exists uq_customers_org_gst_number
  on public.customers (organization_id, lower(trim(gst_number)))
  where gst_number is not null and trim(gst_number) <> '';

-- suppliers GST + supplier_code
drop index if exists public.uq_suppliers_gst_number;
create unique index if not exists uq_suppliers_org_gst_number
  on public.suppliers (organization_id, lower(trim(gst_number)))
  where gst_number is not null and trim(gst_number) <> '';

drop index if exists public.uq_suppliers_supplier_code;
create unique index if not exists uq_suppliers_org_supplier_code
  on public.suppliers (organization_id, supplier_code)
  where supplier_code is not null;

-- bom_headers.bom_code
alter table public.bom_headers drop constraint if exists bom_headers_bom_code_unique;
create unique index if not exists ux_bom_headers_org_bom_code
  on public.bom_headers (organization_id, bom_code);

-- Document numbers
alter table public.sales_orders drop constraint if exists sales_orders_order_number_key;
create unique index if not exists ux_sales_orders_org_order_number
  on public.sales_orders (organization_id, order_number);

alter table public.work_orders drop constraint if exists work_orders_wo_number_key;
create unique index if not exists ux_work_orders_org_wo_number
  on public.work_orders (organization_id, wo_number);

alter table public.purchase_orders drop constraint if exists purchase_orders_po_number_key;
create unique index if not exists ux_purchase_orders_org_po_number
  on public.purchase_orders (organization_id, po_number);

alter table public.purchase_receipts drop constraint if exists purchase_receipts_pr_number_key;
create unique index if not exists ux_purchase_receipts_org_pr_number
  on public.purchase_receipts (organization_id, pr_number);

alter table public.purchase_invoices drop constraint if exists purchase_invoices_pi_number_key;
create unique index if not exists ux_purchase_invoices_org_pi_number
  on public.purchase_invoices (organization_id, pi_number);

alter table public.debit_notes drop constraint if exists debit_notes_dn_number_key;
create unique index if not exists ux_debit_notes_org_dn_number
  on public.debit_notes (organization_id, dn_number);

alter table public.credit_notes drop constraint if exists credit_notes_cn_number_key;
create unique index if not exists ux_credit_notes_org_cn_number
  on public.credit_notes (organization_id, cn_number);

alter table public.dispatch_sales_invoices drop constraint if exists dispatch_sales_invoices_invoice_number_key;
create unique index if not exists ux_dispatch_sales_invoices_org_invoice_number
  on public.dispatch_sales_invoices (organization_id, invoice_number);

alter table public.sales_invoices drop constraint if exists sales_invoices_invoice_number_key;
create unique index if not exists ux_sales_invoices_org_invoice_number
  on public.sales_invoices (organization_id, invoice_number);

alter table public.stock_entries drop constraint if exists stock_entries_se_number_key;
create unique index if not exists ux_stock_entries_org_se_number
  on public.stock_entries (organization_id, se_number);

alter table public.material_entries drop constraint if exists material_entries_me_number_key;
create unique index if not exists ux_material_entries_org_me_number
  on public.material_entries (organization_id, me_number);

alter table public.general_entries drop constraint if exists general_entries_ge_number_key;
create unique index if not exists ux_general_entries_org_ge_number
  on public.general_entries (organization_id, ge_number);

alter table public.journal_entries drop constraint if exists journal_entries_journal_entry_number_key;
create unique index if not exists ux_journal_entries_org_number
  on public.journal_entries (organization_id, journal_entry_number);

drop index if exists public.idx_payment_entries_payment_entry_number;
create unique index if not exists ux_payment_entries_org_number
  on public.payment_entries (organization_id, payment_entry_number)
  where payment_entry_number is not null;

drop index if exists public.ux_dispatch_orders_do_number;
create unique index if not exists ux_dispatch_orders_org_do_number
  on public.dispatch_orders (organization_id, do_number)
  where do_number is not null;

drop index if exists public.ux_mir_request_number;
create unique index if not exists ux_mir_org_request_number
  on public.material_issue_requests (organization_id, request_number)
  where request_number is not null;

alter table public.material_deposit_requests drop constraint if exists material_deposit_requests_request_number_key;
create unique index if not exists ux_mdr_org_request_number
  on public.material_deposit_requests (organization_id, request_number);

-- sequence_registry: composite PK
alter table public.sequence_registry drop constraint if exists sequence_registry_pkey;
alter table public.sequence_registry alter column organization_id set not null;
alter table public.sequence_registry
  add constraint sequence_registry_pkey primary key (organization_id, scope);

-- invoice_settings_profiles
alter table public.invoice_settings_profiles drop constraint if exists uq_invoice_settings_profiles_type_alias;
create unique index if not exists uq_invoice_settings_profiles_org_type_alias
  on public.invoice_settings_profiles (organization_id, setting_type, alias);

drop index if exists public.ux_invoice_settings_profiles_default_per_type;
create unique index if not exists ux_invoice_settings_profiles_org_default_per_type
  on public.invoice_settings_profiles (organization_id, setting_type)
  where is_default = true;

-- purchase profile defaults
alter table public.purchase_terms_profiles drop constraint if exists uq_purchase_terms_profiles_alias;
create unique index if not exists uq_purchase_terms_profiles_org_alias
  on public.purchase_terms_profiles (organization_id, alias);

drop index if exists public.ux_purchase_terms_profiles_default;
create unique index if not exists ux_purchase_terms_profiles_org_default
  on public.purchase_terms_profiles (organization_id)
  where is_default = true;

alter table public.purchase_address_profiles drop constraint if exists uq_purchase_address_profiles_type_alias;
create unique index if not exists uq_purchase_address_profiles_org_type_alias
  on public.purchase_address_profiles (organization_id, profile_type, alias);

drop index if exists public.ux_purchase_address_profiles_default_per_type;
create unique index if not exists ux_purchase_address_profiles_org_default_per_type
  on public.purchase_address_profiles (organization_id, profile_type)
  where is_default = true;

-- planning tasks pending per creator (org-scoped)
drop index if exists public.ux_planning_tasks_one_pending_per_creator;
create unique index if not exists ux_planning_tasks_one_pending_per_creator
  on public.production_planning_tasks (organization_id, created_by)
  where deleted_at is null and planned_date is null and created_by is not null;

-- dispatch sales invoices active per SO/DO (org-scoped via parent FK; index unchanged)


-- Org-scoped sequence functions. Keep legacy single-arg overload for backward compat during transition.

create or replace function public.next_sequence(
  p_organization_id uuid,
  p_scope text
)
returns integer
language plpgsql
as $$
declare
  v_next integer;
begin
  insert into public.sequence_registry (organization_id, scope, last_value)
  values (p_organization_id, p_scope, 1)
  on conflict (organization_id, scope)
  do update set last_value = public.sequence_registry.last_value + 1
  returning last_value into v_next;
  return v_next;
end;
$$;

create or replace function public.sync_sequence_floor(
  p_organization_id uuid,
  p_scope text,
  p_floor integer
)
returns void
language plpgsql
as $$
begin
  if p_floor is null or p_floor < 0 then
    return;
  end if;

  insert into public.sequence_registry (organization_id, scope, last_value)
  values (p_organization_id, p_scope, p_floor)
  on conflict (organization_id, scope)
  do update set last_value = greatest(public.sequence_registry.last_value, excluded.last_value);
end;
$$;

-- Legacy wrapper: routes to default org for any callers not yet updated
create or replace function public.next_sequence(p_scope text)
returns integer
language plpgsql
as $$
declare
  v_org uuid;
begin
  select id into v_org from public.organizations order by created_at asc limit 1;
  if v_org is null then
    raise exception 'No organization found for legacy next_sequence call';
  end if;
  return public.next_sequence(v_org, p_scope);
end;
$$;

create or replace function public.sync_sequence_floor(p_scope text, p_floor integer)
returns void
language plpgsql
as $$
declare
  v_org uuid;
begin
  select id into v_org from public.organizations order by created_at asc limit 1;
  if v_org is null then
    return;
  end if;
  perform public.sync_sequence_floor(v_org, p_scope, p_floor);
end;
$$;

-- issue_material_issue_request: use org-scoped sequences
create or replace function public.issue_material_issue_request(
  p_request_id uuid,
  p_actor_user_id uuid,
  p_actor_name text,
  p_lines jsonb
) returns uuid
language plpgsql
as $function$
declare
  v_req record;
  v_year int;
  v_root int;
  v_sequence_base text;
  v_sub int;
  v_se_number text;
  v_se_id uuid;
  v_line record;
  v_on_hand numeric;
  v_org uuid;
begin
  select *
  into v_req
  from public.material_issue_requests
  where id = p_request_id
  for update;

  if not found then
    raise exception 'REQUEST_NOT_FOUND';
  end if;
  if v_req.status = 'issued' then
    raise exception 'REQUEST_ALREADY_ISSUED';
  end if;
  if v_req.status = 'rejected' then
    raise exception 'REQUEST_DENIED';
  end if;

  v_org := v_req.organization_id;

  insert into public.inventory_balances (organization_id, item_id, qty_on_hand, updated_at)
  select distinct v_org, x.item_id, 0, now()
  from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
  on conflict (organization_id, item_id) do nothing;

  for v_line in
    select x.item_id, sum(x.qty_to_issue) as qty_to_issue
    from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
    group by x.item_id
  loop
    if v_line.qty_to_issue is null or v_line.qty_to_issue <= 0 then
      raise exception 'INVALID_QTY_TO_ISSUE';
    end if;

    if v_line.qty_to_issue >
      coalesce(
        (select l.quantity from public.material_issue_request_lines l
         where l.material_issue_request_id = p_request_id and l.item_id = v_line.item_id),
        0
      ) then
      raise exception 'QTY_EXCEEDS_REQUESTED:%', v_line.item_id;
    end if;

    select ib.qty_on_hand
      into v_on_hand
    from public.inventory_balances ib
    where ib.organization_id = v_org and ib.item_id = v_line.item_id
    for update;

    v_on_hand := coalesce(v_on_hand, 0);
    if v_line.qty_to_issue > v_on_hand then
      raise exception 'INSUFFICIENT_STOCK:%', v_line.item_id;
    end if;
  end loop;

  v_year := extract(year from now())::int;
  v_root := public.next_sequence(v_org, format('se:mir:%s', v_year));
  v_sequence_base := format('%s-%s', v_year, lpad(v_root::text, 5, '0'));
  v_sub := public.next_sequence(v_org, format('se:%s', v_sequence_base));
  v_se_number := format('SE-%s-%s', v_sequence_base, lpad(v_sub::text, 3, '0'));

  insert into public.stock_entries (
    organization_id,
    se_number,
    purpose,
    sequence_base,
    sub_index,
    store_employee_name,
    notes,
    created_by,
    material_issue_request_id
  ) values (
    v_org,
    v_se_number,
    'issue_raw_material',
    v_sequence_base,
    v_sub,
    p_actor_name,
    format('Issued against %s', coalesce(v_req.request_number::text, v_req.id::text)),
    p_actor_user_id,
    p_request_id
  )
  returning id into v_se_id;

  insert into public.stock_entry_lines (organization_id, stock_entry_id, item_id, quantity, direction)
  select
    v_org,
    v_se_id,
    x.item_id,
    sum(x.qty_to_issue),
    'out'
  from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
  group by x.item_id;

  insert into public.production_line_materials (production_line_id, item_id, qty_on_hand, updated_at)
  select v_req.production_line_id, x.item_id, sum(x.qty_to_issue), now()
  from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
  group by x.item_id
  on conflict (production_line_id, item_id)
  do update set
    qty_on_hand = public.production_line_materials.qty_on_hand + excluded.qty_on_hand,
    updated_at = now();

  insert into public.production_line_material_transactions (
    organization_id,
    production_line_id, item_id, qty_delta, reason, source_type, source_id, created_by
  )
  select
    v_org,
    v_req.production_line_id,
    x.item_id,
    sum(x.qty_to_issue),
    'material_issue_issue_credit',
    'material_issue_requests',
    p_request_id,
    p_actor_user_id
  from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
  group by x.item_id;

  update public.material_issue_request_lines l
  set issued_qty = x.qty_to_issue
  from (
    select item_id, sum(qty_to_issue) as qty_to_issue
    from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
    group by item_id
  ) as x
  where l.material_issue_request_id = p_request_id
    and l.item_id = x.item_id;

  update public.material_issue_requests
  set
    status = 'issued',
    issued_by = p_actor_user_id,
    issued_by_name = p_actor_name,
    issued_at = now(),
    updated_at = now()
  where id = p_request_id;

  return v_se_id;
end;
$function$;


-- apply_stock_line trigger: org-scoped inventory (applied separately during rollout)

create or replace function public.apply_stock_line()
 returns trigger
 language plpgsql
as $function$
declare
  v_delta numeric(18, 4);
  v_item uuid;
  v_se uuid;
  v_uid uuid;
  v_org uuid;
  v_new_bal numeric(18, 4);
begin
  v_item := new.item_id;
  v_se := new.stock_entry_id;
  select created_by, organization_id into v_uid, v_org
  from public.stock_entries where id = v_se;

  if v_org is null then
    raise exception 'stock_entry missing organization_id';
  end if;

  if new.direction = 'in' then
    v_delta := new.quantity;
    insert into public.inventory_balances (organization_id, item_id, qty_on_hand)
    values (v_org, v_item, v_delta)
    on conflict (organization_id, item_id) do update
    set qty_on_hand = public.inventory_balances.qty_on_hand + v_delta,
        updated_at = now()
    returning qty_on_hand into v_new_bal;
  else
    v_delta := -new.quantity;
    update public.inventory_balances
    set qty_on_hand = public.inventory_balances.qty_on_hand - new.quantity,
        updated_at = now()
    where organization_id = v_org
      and item_id = v_item
      and public.inventory_balances.qty_on_hand >= new.quantity
    returning qty_on_hand into v_new_bal;

    if not found then
      raise exception 'Insufficient inventory for item %', v_item;
    end if;
  end if;

  if v_new_bal is null then
    select qty_on_hand into v_new_bal
    from public.inventory_balances
    where organization_id = v_org and item_id = v_item;
  end if;

  if v_new_bal < 0 then
    raise exception 'Negative inventory not allowed for item %', v_item;
  end if;

  insert into public.stock_ledger (
    organization_id, item_id, qty_delta, ref_type, ref_id,
    stock_entry_id, stock_entry_line_id, created_by
  )
  values (
    v_org, v_item, v_delta, 'stock_entry', v_se, v_se, new.id, v_uid
  );

  return new;
end;
$function$;

-- --- onboarding_and_access ---
-- User onboarding: profile fields, organization details, progress tracking, checklist tasks.

-- =============================================================================
-- User profile fields (step 1)
-- =============================================================================

alter table public.users
  add column if not exists phone text,
  add column if not exists designation text;

-- =============================================================================
-- Organization details (step 2)
-- =============================================================================

alter table public.organizations
  add column if not exists gstin text,
  add column if not exists industry text,
  add column if not exists business_type text,
  add column if not exists fiscal_year_start_month smallint
    check (fiscal_year_start_month is null or fiscal_year_start_month between 1 and 12),
  add column if not exists base_currency text not null default 'INR',
  add column if not exists timezone text not null default 'Asia/Kolkata',
  add column if not exists address jsonb not null default '{}'::jsonb;

-- =============================================================================
-- onboarding_progress (one row per organization)
-- =============================================================================

create table if not exists public.onboarding_progress (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null unique references public.organizations(id) on delete cascade,
  wizard_completed boolean not null default false,
  wizard_step smallint not null default 0
    check (wizard_step between 0 and 3),
  progress_percent smallint not null default 0
    check (progress_percent between 0 and 100),
  checklist_dismissed boolean not null default false,
  checklist_intro_seen boolean not null default false,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_onboarding_progress_org
  on public.onboarding_progress(organization_id);

-- =============================================================================
-- onboarding_tasks (checklist items per organization)
-- =============================================================================

do $$ begin
  create type public.onboarding_task_status as enum ('pending', 'skipped', 'completed');
exception when duplicate_object then null;
end $$;

create table if not exists public.onboarding_tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  task_key text not null,
  status public.onboarding_task_status not null default 'pending',
  completed_at timestamptz,
  skipped_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_onboarding_tasks_org_key unique (organization_id, task_key),
  constraint chk_onboarding_tasks_key check (
    task_key in (
      'company_profile',
      'add_employees',
      'import_customers',
      'import_suppliers',
      'import_products',
      'configure_warehouses',
      'configure_chart_of_accounts',
      'invite_team',
      'first_invoice',
      'first_purchase_order'
    )
  )
);

create index if not exists idx_onboarding_tasks_org
  on public.onboarding_tasks(organization_id);

-- Seed progress + tasks for existing organizations
insert into public.onboarding_progress (
  organization_id,
  wizard_completed,
  wizard_step,
  progress_percent,
  checklist_intro_seen
)
select o.id, true, 3, 0, true
from public.organizations o
on conflict (organization_id) do nothing;

insert into public.onboarding_tasks (organization_id, task_key, status)
select o.id, t.task_key, 'pending'::public.onboarding_task_status
from public.organizations o
cross join (
  values
    ('company_profile'),
    ('add_employees'),
    ('import_customers'),
    ('import_suppliers'),
    ('import_products'),
    ('configure_warehouses'),
    ('configure_chart_of_accounts'),
    ('invite_team'),
    ('first_invoice'),
    ('first_purchase_order')
) as t(task_key)
on conflict (organization_id, task_key) do nothing;


-- Employee ERP invitations: link invites to HR records, enforce unique emails.

alter table public.invitations
  add column if not exists employee_id uuid references public.employees(id) on delete cascade;

create index if not exists idx_invitations_employee on public.invitations(employee_id);

-- One active (unaccepted) invite per employee
create unique index if not exists uq_invitations_employee_pending
  on public.invitations(employee_id)
  where employee_id is not null and accepted_at is null;

-- Globally unique login email
create unique index if not exists uq_users_email_lower
  on public.users (lower(trim(email)));

-- Unique work email per organization (employee contacts)
create unique index if not exists uq_employee_contacts_org_email
  on public.employee_contacts (organization_id, lower(trim(email)))
  where email is not null and trim(email) <> '';


-- Per-user granular permissions within an organization

create table if not exists public.organization_user_permissions (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  permission text not null,
  granted_at timestamptz not null default now(),
  primary key (organization_id, user_id, permission)
);

create index if not exists idx_org_user_permissions_user
  on public.organization_user_permissions(user_id);

create index if not exists idx_org_user_permissions_org
  on public.organization_user_permissions(organization_id);

comment on table public.organization_user_permissions is
  'Granular resource.action grants per org member; owners/admins bypass via middleware.';
