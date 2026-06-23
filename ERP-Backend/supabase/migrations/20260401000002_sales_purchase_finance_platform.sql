-- =============================================================================
-- 02_sales_purchase_finance_platform.sql
-- Run order: 2 of 3
-- Sales, purchase, finance, and platform master data
-- =============================================================================

-- --- sales_invoicing ---
-- Sales and invoicing
-- Invoice profiles, dispatch sales invoices, cancellation, seeds.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260507130000_invoice_settings_profiles.sql
-- =============================================================================

create table if not exists public.invoice_settings_profiles (
  id uuid primary key default gen_random_uuid(),
  setting_type text not null check (setting_type in ('terms', 'bank', 'company')),
  alias text not null,
  is_default boolean not null default false,
  data jsonb not null default '{}'::jsonb,
  created_by uuid references public.users(id),
  updated_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_invoice_settings_profiles_type_alias unique (setting_type, alias)
);

create unique index if not exists ux_invoice_settings_profiles_default_per_type
  on public.invoice_settings_profiles(setting_type)
  where is_default = true;

create index if not exists idx_invoice_settings_profiles_type_created
  on public.invoice_settings_profiles(setting_type, created_at desc);

alter table public.invoice_settings_profiles enable row level security;

drop policy if exists invoice_settings_profiles_read_all on public.invoice_settings_profiles;
create policy invoice_settings_profiles_read_all
  on public.invoice_settings_profiles for select
  to authenticated
  using (true);

drop policy if exists invoice_settings_profiles_write_admin_accountant on public.invoice_settings_profiles;
create policy invoice_settings_profiles_write_admin_accountant
  on public.invoice_settings_profiles for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'accountant')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'accountant')
    )
  );


-- =============================================================================
-- Source: 20260507141000_dispatch_sales_invoices.sql
-- =============================================================================

create table if not exists public.dispatch_sales_invoices (
  id uuid primary key default gen_random_uuid(),
  invoice_number text not null unique,
  sales_order_id uuid not null references public.sales_orders(id),
  dispatch_order_id uuid not null references public.dispatch_orders(id),
  customer_id uuid references public.customers(id),
  status text not null default 'active' check (status in ('active', 'cancelled')),
  terms_profile_id uuid references public.invoice_settings_profiles(id),
  bank_profile_id uuid references public.invoice_settings_profiles(id),
  company_profile_id uuid references public.invoice_settings_profiles(id),
  terms_text text not null,
  bank_data jsonb not null default '{}'::jsonb,
  company_data jsonb not null default '{}'::jsonb,
  total_amount numeric(14,2) not null default 0,
  created_by uuid references public.users(id),
  generated_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.dispatch_sales_invoice_lines (
  id uuid primary key default gen_random_uuid(),
  dispatch_sales_invoice_id uuid not null references public.dispatch_sales_invoices(id) on delete cascade,
  dispatch_order_line_id uuid references public.dispatch_order_lines(id),
  item_id uuid not null references public.items(id),
  item_sku text,
  item_name text,
  hsn text,
  uom text,
  quantity numeric(14,3) not null check (quantity > 0),
  mrp numeric(14,3) not null default 0,
  unit_price numeric(14,3) not null default 0,
  line_total numeric(14,2) not null default 0,
  created_at timestamptz not null default now()
);

create unique index if not exists ux_dispatch_sales_invoices_active_per_so_do
  on public.dispatch_sales_invoices(sales_order_id, dispatch_order_id)
  where status = 'active';

create index if not exists idx_dispatch_sales_invoices_sales_order
  on public.dispatch_sales_invoices(sales_order_id, created_at desc);

create index if not exists idx_dispatch_sales_invoices_dispatch_order
  on public.dispatch_sales_invoices(dispatch_order_id, created_at desc);

create index if not exists idx_dispatch_sales_invoice_lines_invoice
  on public.dispatch_sales_invoice_lines(dispatch_sales_invoice_id);

alter table public.dispatch_sales_invoices enable row level security;
alter table public.dispatch_sales_invoice_lines enable row level security;

drop policy if exists dispatch_sales_invoices_read_all on public.dispatch_sales_invoices;
create policy dispatch_sales_invoices_read_all
  on public.dispatch_sales_invoices for select
  to authenticated
  using (true);

drop policy if exists dispatch_sales_invoices_write_admin_accountant on public.dispatch_sales_invoices;
create policy dispatch_sales_invoices_write_admin_accountant
  on public.dispatch_sales_invoices for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'accountant')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'accountant')
    )
  );

drop policy if exists dispatch_sales_invoice_lines_read_all on public.dispatch_sales_invoice_lines;
create policy dispatch_sales_invoice_lines_read_all
  on public.dispatch_sales_invoice_lines for select
  to authenticated
  using (true);

drop policy if exists dispatch_sales_invoice_lines_write_admin_accountant on public.dispatch_sales_invoice_lines;
create policy dispatch_sales_invoice_lines_write_admin_accountant
  on public.dispatch_sales_invoice_lines for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'accountant')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'accountant')
    )
  );


-- =============================================================================
-- Source: 20260507162000_sales_order_purchase_order_link.sql
-- =============================================================================

alter table public.sales_orders
  add column if not exists po_number text,
  add column if not exists po_file_path text,
  add column if not exists po_file_name text;

insert into storage.buckets (id, name, public)
values ('sales-order-po', 'sales-order-po', false)
on conflict (id) do update set public = excluded.public;


-- =============================================================================
-- Source: 20260507170000_dispatch_sales_invoice_cancellation_flow.sql
-- =============================================================================

alter table public.dispatch_sales_invoices
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancellation_reason text,
  add column if not exists cancelled_by uuid references public.users(id),
  add column if not exists cancelled_by_name text,
  add column if not exists cancellation_stock_entry_id uuid references public.stock_entries(id),
  add column if not exists stock_issue_entry_id uuid references public.stock_entries(id),
  add column if not exists regenerated_from_invoice_id uuid references public.dispatch_sales_invoices(id);

create index if not exists idx_dispatch_sales_invoices_cancelled_at
  on public.dispatch_sales_invoices(cancelled_at desc)
  where status = 'cancelled';

create index if not exists idx_dispatch_sales_invoices_regenerated_from
  on public.dispatch_sales_invoices(regenerated_from_invoice_id);

alter table public.stock_entries
  add column if not exists dispatch_sales_invoice_id uuid references public.dispatch_sales_invoices(id);

create index if not exists idx_stock_entries_dispatch_sales_invoice
  on public.stock_entries(dispatch_sales_invoice_id)
  where deleted_at is null;


-- =============================================================================
-- Source: 20260522120000_seed_default_invoice_profiles.sql
-- =============================================================================

-- Seed default company + bank profiles for proforma / document seller block (idempotent).
insert into public.invoice_settings_profiles (setting_type, alias, is_default, data)
select
  'company',
  'Default Company',
  true,
  jsonb_build_object(
    'name', 'JAGAN LAMPS LIMITED',
    'address', 'NARELA PIAO MANIHARI ROAD, KUNDLI-131028, DISTT. SONEPAT' || E'\n' || 'HARYANA, INDIA',
    'gstin', '06AAACJ0689D1Z8',
    'pan', 'AAACJ0689D',
    'cin', 'L31501HR1993PLCO33993',
    'tel', '8814805077',
    'email', 'accounts@jaganlamps.com'
  )
where not exists (
  select 1 from public.invoice_settings_profiles
  where setting_type = 'company' and is_default = true
);

insert into public.invoice_settings_profiles (setting_type, alias, is_default, data)
select
  'bank',
  'Default Bank',
  true,
  jsonb_build_object(
    'account_name', 'JAGAN LAMPS LIMITED',
    'bank_branch', 'Standard Chartered Bank, Branch - Sansad Marg, Delhi 110001',
    'account_number', '52505902520',
    'ifsc_code', 'SCBL0036027'
  )
where not exists (
  select 1 from public.invoice_settings_profiles
  where setting_type = 'bank' and is_default = true
);


-- --- purchase_module ---
-- Purchase module
-- Suppliers, POs, receipts, purchase invoices.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260508133000_supplier_master_flow.sql
-- =============================================================================

alter table public.suppliers
  add column if not exists supplier_code text,
  add column if not exists address text,
  add column if not exists supplier_type text not null default 'domestic',
  add column if not exists gst_number text,
  add column if not exists gst_name text,
  add column if not exists gst_address text,
  add column if not exists gst_certificate_url text,
  add column if not exists pan text,
  add column if not exists supplier_country text,
  add column if not exists tax_identification_number text,
  add column if not exists bank_name_on_account text,
  add column if not exists bank_name text,
  add column if not exists bank_branch text,
  add column if not exists bank_account_number text,
  add column if not exists ifsc_code text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'suppliers_supplier_type_check'
  ) then
    alter table public.suppliers
      add constraint suppliers_supplier_type_check
      check (supplier_type in ('domestic', 'international'));
  end if;
end $$;

create table if not exists public.supplier_contacts (
  id uuid primary key default gen_random_uuid(),
  supplier_id uuid not null references public.suppliers(id) on delete cascade,
  name text not null,
  designation text not null,
  phone text,
  email text,
  is_primary boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_supplier_contacts_supplier_id
  on public.supplier_contacts(supplier_id);

create table if not exists public.supplier_items (
  supplier_id uuid not null references public.suppliers(id) on delete cascade,
  item_id uuid not null references public.items(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (supplier_id, item_id)
);

create index if not exists idx_supplier_items_item_id
  on public.supplier_items(item_id);

create unique index if not exists uq_suppliers_supplier_code
  on public.suppliers(supplier_code)
  where supplier_code is not null;

insert into storage.buckets (id, name, public)
values ('supplier-documents', 'supplier-documents', false)
on conflict (id) do nothing;


-- =============================================================================
-- Source: 20260508162500_purchase_order_draft_generate_flow.sql
-- =============================================================================

alter table public.purchase_orders
  add column if not exists terms_profile_id uuid references public.invoice_settings_profiles(id),
  add column if not exists terms_text text;

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'purchase_orders'
      and column_name = 'status'
      and data_type = 'text'
  ) then
    update public.purchase_orders
    set status = case
      when status in ('pending_approval', 'approved', 'completed', 'cancelled') then 'generated'
      else status
    end;

    alter table public.purchase_orders
      drop constraint if exists purchase_orders_status_check;

    alter table public.purchase_orders
      add constraint purchase_orders_status_check
      check (status in ('draft', 'generated', 'goods_received', 'closed'));
  end if;
end $$;


-- =============================================================================
-- Source: 20260508170500_purchase_terms_profiles.sql
-- =============================================================================

create table if not exists public.purchase_terms_profiles (
  id uuid primary key default gen_random_uuid(),
  alias text not null,
  is_default boolean not null default false,
  terms_text text not null,
  created_by uuid references public.users(id),
  updated_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_purchase_terms_profiles_alias unique (alias)
);

create unique index if not exists ux_purchase_terms_profiles_default
  on public.purchase_terms_profiles(is_default)
  where is_default = true;


-- =============================================================================
-- Source: 20260508173000_fix_purchase_orders_terms_profile_fk.sql
-- =============================================================================

alter table public.purchase_orders
  drop constraint if exists purchase_orders_terms_profile_id_fkey;

alter table public.purchase_orders
  add constraint purchase_orders_terms_profile_id_fkey
  foreign key (terms_profile_id)
  references public.purchase_terms_profiles(id);


-- =============================================================================
-- Source: 20260508175000_purchase_address_profiles_and_po_addresses.sql
-- =============================================================================

create table if not exists public.purchase_address_profiles (
  id uuid primary key default gen_random_uuid(),
  profile_type text not null check (profile_type in ('delivery', 'billing')),
  alias text not null,
  address_text text not null,
  is_default boolean not null default false,
  created_by uuid references public.users(id),
  updated_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_purchase_address_profiles_type_alias unique (profile_type, alias)
);

create unique index if not exists ux_purchase_address_profiles_default_per_type
  on public.purchase_address_profiles(profile_type)
  where is_default = true;

alter table public.purchase_orders
  add column if not exists delivery_profile_id uuid references public.purchase_address_profiles(id),
  add column if not exists billing_profile_id uuid references public.purchase_address_profiles(id),
  add column if not exists delivery_address_text text,
  add column if not exists billing_address_text text;


-- =============================================================================
-- Source: 20260509154500_purchase_receipts_schema.sql
-- =============================================================================

alter table public.stock_entries
  drop constraint if exists stock_entries_purchase_invoice_id_fkey;

alter table public.payments
  drop constraint if exists payments_purchase_invoice_id_fkey,
  drop constraint if exists chk_one_target;

delete from public.payments
where target::text = 'purchase_invoice';

drop table if exists public.purchase_invoice_lines cascade;
drop table if exists public.purchase_invoices cascade;

do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'invoice_approval_status'
  ) then
    create type public.invoice_approval_status as enum ('draft', 'pending_approval', 'approved', 'paid', 'cancelled');
  end if;
end $$;

create table if not exists public.purchase_receipts (
  id uuid primary key default gen_random_uuid(),
  pr_number text unique not null,
  supplier_id uuid not null references public.suppliers(id),
  purchase_order_id uuid not null references public.purchase_orders(id),
  receipt_date timestamptz default now(),
  due_date date,
  status public.invoice_approval_status not null default 'pending_approval',
  total_amount numeric(15,2) not null default 0,
  notes text,
  created_by uuid references public.users(id),
  approved_by uuid references public.users(id),
  approved_at timestamptz,
  version_no integer default 1,
  superseded_by_id uuid references public.purchase_receipts(id),
  previous_version_id uuid references public.purchase_receipts(id),
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  uploaded_by_name text,
  uploaded_at timestamptz,
  received_at date,
  freight_charges numeric(15,2),
  freight_paid_by text,
  amount_paid numeric(15,2) not null default 0,
  is_item_paid boolean not null default false,
  payment_status text not null default 'UNPAID',
  seller_sales_invoice_file_path text,
  seller_sales_invoice_file_name text,
  payment_receipt_file_path text,
  payment_receipt_file_name text,
  seller_sales_invoice_number text,
  constraint purchase_receipts_payment_status_check
    check (payment_status in ('UNPAID', 'PARTIAL PAID', 'PAID'))
);

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_receipts' and column_name = 'purchase_receipt_number'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_receipts' and column_name = 'seller_sales_invoice_number'
  ) then
    alter table public.purchase_receipts rename column purchase_receipt_number to seller_sales_invoice_number;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_receipts' and column_name = 'purchase_receipt_file_path'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_receipts' and column_name = 'seller_sales_invoice_file_path'
  ) then
    alter table public.purchase_receipts rename column purchase_receipt_file_path to seller_sales_invoice_file_path;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_receipts' and column_name = 'purchase_receipt_file_name'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_receipts' and column_name = 'seller_sales_invoice_file_name'
  ) then
    alter table public.purchase_receipts rename column purchase_receipt_file_name to seller_sales_invoice_file_name;
  end if;
end $$;

alter table public.purchase_receipts
  add column if not exists seller_sales_invoice_number text,
  add column if not exists seller_sales_invoice_file_path text,
  add column if not exists seller_sales_invoice_file_name text;

alter table public.purchase_receipts
  alter column purchase_order_id set not null;

create table if not exists public.purchase_receipt_lines (
  id uuid primary key default gen_random_uuid(),
  purchase_receipt_id uuid not null references public.purchase_receipts(id) on delete cascade,
  item_id uuid not null references public.items(id),
  quantity numeric(14,3) not null check (quantity > 0),
  unit_price numeric(15,2),
  line_total numeric(15,2)
);

alter table public.purchase_receipts enable row level security;
alter table public.purchase_receipt_lines enable row level security;

alter table public.stock_entries
  drop column if exists purchase_invoice_id,
  add column if not exists purchase_receipt_id uuid references public.purchase_receipts(id);

create index if not exists idx_stock_entries_purchase_receipt
  on public.stock_entries(purchase_receipt_id)
  where deleted_at is null;

alter type public.payment_target add value if not exists 'purchase_receipt';

alter table public.payments
  drop column if exists purchase_invoice_id,
  add column if not exists purchase_receipt_id uuid references public.purchase_receipts(id);

alter table public.payments
  add constraint chk_one_target
  check (
    (
      target::text = 'sales_invoice'
      and sales_invoice_id is not null
      and purchase_receipt_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'purchase_receipt'
      and purchase_receipt_id is not null
      and sales_invoice_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'general_entry'
      and general_entry_id is not null
      and sales_invoice_id is null
      and purchase_receipt_id is null
    )
  );

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'purchase_invoice_file_path'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'seller_sales_invoice_file_path'
  ) then
    alter table public.purchase_orders rename column purchase_invoice_file_path to seller_sales_invoice_file_path;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'purchase_invoice_file_name'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'seller_sales_invoice_file_name'
  ) then
    alter table public.purchase_orders rename column purchase_invoice_file_name to seller_sales_invoice_file_name;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'purchase_invoice_uploaded_at'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'seller_sales_invoice_uploaded_at'
  ) then
    alter table public.purchase_orders rename column purchase_invoice_uploaded_at to seller_sales_invoice_uploaded_at;
  end if;

  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'purchase_invoice_uploaded_by'
  ) and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'purchase_orders' and column_name = 'seller_sales_invoice_uploaded_by'
  ) then
    alter table public.purchase_orders rename column purchase_invoice_uploaded_by to seller_sales_invoice_uploaded_by;
  end if;
end $$;

alter table public.purchase_orders
  add column if not exists seller_sales_invoice_file_path text,
  add column if not exists seller_sales_invoice_file_name text,
  add column if not exists seller_sales_invoice_uploaded_at timestamptz,
  add column if not exists seller_sales_invoice_uploaded_by uuid references public.users(id);

insert into storage.buckets (id, name, public)
values
  ('seller-sales-invoices', 'seller-sales-invoices', false),
  ('seller-sales-invoice-documents', 'seller-sales-invoice-documents', false)
on conflict (id) do nothing;


-- =============================================================================
-- Source: 20260511120000_purchase_receipt_discrepancies.sql
-- =============================================================================

create table if not exists public.purchase_receipt_discrepancies (
  id uuid primary key default gen_random_uuid(),
  purchase_receipt_id uuid not null references public.purchase_receipts(id) on delete cascade,
  issue_type text not null,
  item_id uuid references public.items(id),
  sku text,
  item_name text,
  po_unit_price numeric(15,2),
  seller_invoice_unit_price numeric(15,2),
  po_quantity numeric(14,3),
  seller_invoice_quantity numeric(14,3),
  quantity_received numeric(14,3),
  rejection_quantity numeric(14,3),
  notes text,
  created_at timestamptz not null default now(),
  constraint purchase_receipt_discrepancies_issue_type_check
    check (issue_type in ('price_mismatch', 'qty_mismatch', 'item_mismatch', 'quality_issue', 'other'))
);

create index if not exists idx_purchase_receipt_discrepancies_receipt
  on public.purchase_receipt_discrepancies(purchase_receipt_id);

alter table public.purchase_receipt_discrepancies enable row level security;


-- =============================================================================
-- Source: 20260511140000_purchase_invoices.sql
-- =============================================================================

create table if not exists public.purchase_invoices (
  id uuid primary key default gen_random_uuid(),
  pi_number text unique not null,
  purchase_order_id uuid not null references public.purchase_orders(id),
  supplier_id uuid not null references public.suppliers(id),
  status public.invoice_approval_status not null default 'draft',
  total_amount numeric(15,2) not null default 0,
  notes text,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.purchase_invoice_receipts (
  id uuid primary key default gen_random_uuid(),
  purchase_invoice_id uuid not null references public.purchase_invoices(id) on delete cascade,
  purchase_receipt_id uuid not null references public.purchase_receipts(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint purchase_invoice_receipts_receipt_unique unique (purchase_receipt_id)
);

create index if not exists idx_purchase_invoices_purchase_order
  on public.purchase_invoices(purchase_order_id);

create index if not exists idx_purchase_invoices_supplier
  on public.purchase_invoices(supplier_id);

create index if not exists idx_purchase_invoice_receipts_invoice
  on public.purchase_invoice_receipts(purchase_invoice_id);

alter table public.purchase_invoices enable row level security;
alter table public.purchase_invoice_receipts enable row level security;


-- =============================================================================
-- Source: 20260511150000_purchase_invoice_lines.sql
-- =============================================================================

create table if not exists public.purchase_invoice_lines (
  id uuid primary key default gen_random_uuid(),
  purchase_invoice_id uuid not null references public.purchase_invoices(id) on delete cascade,
  purchase_receipt_id uuid not null references public.purchase_receipts(id) on delete restrict,
  item_id uuid not null references public.items(id),
  quantity numeric(14,3) not null check (quantity > 0),
  unit_price numeric(15,2) not null default 0,
  line_total numeric(15,2) not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_purchase_invoice_lines_invoice
  on public.purchase_invoice_lines(purchase_invoice_id);

create index if not exists idx_purchase_invoice_lines_receipt
  on public.purchase_invoice_lines(purchase_receipt_id);

alter table public.purchase_invoice_lines enable row level security;


-- =============================================================================
-- Source: 20260511160000_purchase_invoice_payments.sql
-- =============================================================================

alter table public.payments
  add column if not exists payment_number text,
  add column if not exists purchase_invoice_id uuid references public.purchase_invoices(id),
  add column if not exists deposited_name_on_account text,
  add column if not exists deposited_bank_name text,
  add column if not exists deposited_account_number text,
  add column if not exists deposited_ifsc_code text,
  add column if not exists payment_receipt_file_path text,
  add column if not exists payment_receipt_file_name text;

create unique index if not exists idx_payments_payment_number
  on public.payments(payment_number)
  where payment_number is not null;

create index if not exists idx_payments_purchase_invoice
  on public.payments(purchase_invoice_id)
  where purchase_invoice_id is not null;

alter table public.payments
  drop constraint if exists chk_one_target;

alter table public.payments
  add constraint chk_one_target
  check (
    (
      target::text = 'sales_invoice'
      and sales_invoice_id is not null
      and purchase_receipt_id is null
      and purchase_invoice_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'purchase_receipt'
      and purchase_receipt_id is not null
      and sales_invoice_id is null
      and purchase_invoice_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'general_entry'
      and general_entry_id is not null
      and sales_invoice_id is null
      and purchase_receipt_id is null
      and purchase_invoice_id is null
    )
    or (
      target::text = 'purchase_invoice'
      and purchase_invoice_id is not null
      and sales_invoice_id is null
      and purchase_receipt_id is null
      and general_entry_id is null
    )
  );


-- --- finance_accounting ---
-- Finance and accounting
-- Debit notes, payments, journals, credit notes.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260512120000_debit_notes.sql
-- =============================================================================

create table if not exists public.debit_notes (
  id uuid primary key default gen_random_uuid(),
  dn_number text unique not null,
  debit_note_date date not null default current_date,
  supplier_id uuid not null references public.suppliers(id),
  purchase_order_id uuid references public.purchase_orders(id),
  original_invoice_number text,
  original_invoice_date date,
  transport text,
  vehicle_no text,
  carton_count text,
  eway_bill_number text,
  subtotal numeric(15,2) not null default 0,
  cgst_amount numeric(15,2) not null default 0,
  sgst_amount numeric(15,2) not null default 0,
  grand_total numeric(15,2) not null default 0,
  rounded_total numeric(15,2) not null default 0,
  total_qty numeric(14,3) not null default 0,
  amount_in_words text,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.debit_note_lines (
  id uuid primary key default gen_random_uuid(),
  debit_note_id uuid not null references public.debit_notes(id) on delete cascade,
  item_id uuid references public.items(id),
  sku text,
  item_name text not null,
  quantity numeric(14,3) not null check (quantity > 0),
  uom text,
  unit_price numeric(15,2) not null default 0,
  line_total numeric(15,2) not null default 0,
  hsn text,
  return_item boolean not null default false,
  sort_index integer not null default 0
);

create table if not exists public.debit_note_purchase_receipts (
  id uuid primary key default gen_random_uuid(),
  debit_note_id uuid not null references public.debit_notes(id) on delete cascade,
  purchase_receipt_id uuid not null references public.purchase_receipts(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint debit_note_purchase_receipts_unique unique (debit_note_id, purchase_receipt_id)
);

create table if not exists public.debit_note_purchase_invoices (
  id uuid primary key default gen_random_uuid(),
  debit_note_id uuid not null references public.debit_notes(id) on delete cascade,
  purchase_invoice_id uuid not null references public.purchase_invoices(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint debit_note_purchase_invoices_unique unique (debit_note_id, purchase_invoice_id)
);

create index if not exists idx_debit_notes_supplier on public.debit_notes(supplier_id);
create index if not exists idx_debit_notes_purchase_order on public.debit_notes(purchase_order_id);
create index if not exists idx_debit_note_lines_note on public.debit_note_lines(debit_note_id);
create index if not exists idx_debit_note_purchase_receipts_receipt on public.debit_note_purchase_receipts(purchase_receipt_id);
create index if not exists idx_debit_note_purchase_invoices_invoice on public.debit_note_purchase_invoices(purchase_invoice_id);

alter table public.stock_entries
  add column if not exists debit_note_id uuid references public.debit_notes(id);

create index if not exists idx_stock_entries_debit_note
  on public.stock_entries(debit_note_id)
  where debit_note_id is not null;

alter table public.debit_notes enable row level security;
alter table public.debit_note_lines enable row level security;
alter table public.debit_note_purchase_receipts enable row level security;
alter table public.debit_note_purchase_invoices enable row level security;


-- =============================================================================
-- Source: 20260512123000_debit_note_stock_entry_purpose.sql
-- =============================================================================

alter type public.stock_entry_purpose add value if not exists 'debit_note_return';


-- =============================================================================
-- Source: 20260512131500_payment_entries.sql
-- =============================================================================

do $$
begin
  if to_regclass('public.payments') is not null
     and to_regclass('public.payment_entries') is null then
    alter table public.payments rename to payment_entries;
  end if;
end $$;

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'payment_entries'
      and column_name = 'payment_number'
  ) and not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'payment_entries'
      and column_name = 'payment_entry_number'
  ) then
    alter table public.payment_entries rename column payment_number to payment_entry_number;
  end if;
end $$;

do $$
begin
  if to_regclass('public.idx_payments_payment_number') is not null
     and to_regclass('public.idx_payment_entries_payment_entry_number') is null then
    alter index public.idx_payments_payment_number rename to idx_payment_entries_payment_entry_number;
  end if;

  if to_regclass('public.idx_payments_purchase_invoice') is not null
     and to_regclass('public.idx_payment_entries_purchase_invoice') is null then
    alter index public.idx_payments_purchase_invoice rename to idx_payment_entries_purchase_invoice;
  end if;
end $$;

alter type public.payment_target add value if not exists 'payment_entry';

alter table public.payment_entries
  add column if not exists supplier_id uuid references public.suppliers(id),
  add column if not exists customer_id uuid references public.customers(id),
  add column if not exists entity_name text;

create index if not exists idx_payment_entries_supplier
  on public.payment_entries(supplier_id)
  where supplier_id is not null;

create index if not exists idx_payment_entries_customer
  on public.payment_entries(customer_id)
  where customer_id is not null;

alter table public.payment_entries
  drop constraint if exists chk_one_target;

alter table public.payment_entries
  add constraint chk_one_target
  check (
    (
      target::text = 'sales_invoice'
      and sales_invoice_id is not null
      and purchase_receipt_id is null
      and purchase_invoice_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'purchase_receipt'
      and purchase_receipt_id is not null
      and sales_invoice_id is null
      and purchase_invoice_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'general_entry'
      and general_entry_id is not null
      and sales_invoice_id is null
      and purchase_receipt_id is null
      and purchase_invoice_id is null
    )
    or (
      target::text = 'purchase_invoice'
      and purchase_invoice_id is not null
      and sales_invoice_id is null
      and purchase_receipt_id is null
      and general_entry_id is null
    )
    or (
      target::text = 'payment_entry'
      and sales_invoice_id is null
      and purchase_receipt_id is null
      and purchase_invoice_id is null
      and general_entry_id is null
      and (
        supplier_id is not null
        or customer_id is not null
        or coalesce(trim(entity_name), '') <> ''
      )
    )
  );


-- =============================================================================
-- Source: 20260513140000_journal_entries.sql
-- =============================================================================

create table if not exists public.journal_entries (
  id uuid primary key default gen_random_uuid(),
  journal_entry_number text not null unique,
  direction text not null check (direction in ('received', 'made')),
  entity_type text not null check (entity_type in ('supplier', 'customer', 'employee', 'other')),
  supplier_id uuid references public.suppliers(id),
  customer_id uuid references public.customers(id),
  employee_id uuid references public.employees(id),
  other_name text,
  other_company text,
  other_designation text,
  other_phone_number text,
  other_note text,
  transaction_date timestamptz not null,
  amount numeric not null check (amount > 0),
  description text,
  payment_receipt_file_path text,
  payment_receipt_file_name text,
  sales_invoice_file_path text,
  sales_invoice_file_name text,
  link_category text check (
    link_category is null
    or link_category in ('purchase', 'sale', 'maintenance', 'hr', 'business_event', 'miscellaneous')
  ),
  purchase_order_id uuid references public.purchase_orders(id),
  purchase_receipt_id uuid references public.purchase_receipts(id),
  purchase_invoice_id uuid references public.purchase_invoices(id),
  dispatch_sales_invoice_id uuid references public.dispatch_sales_invoices(id),
  sales_order_id uuid references public.sales_orders(id),
  created_by uuid not null references public.users(id),
  created_at timestamptz not null default now(),
  constraint chk_journal_entry_entity check (
    (
      entity_type = 'supplier'
      and supplier_id is not null
      and customer_id is null
      and employee_id is null
    )
    or (
      entity_type = 'customer'
      and customer_id is not null
      and supplier_id is null
      and employee_id is null
    )
    or (
      entity_type = 'employee'
      and employee_id is not null
      and supplier_id is null
      and customer_id is null
    )
    or (
      entity_type = 'other'
      and supplier_id is null
      and customer_id is null
      and employee_id is null
      and coalesce(trim(other_name), '') <> ''
      and coalesce(trim(other_phone_number), '') <> ''
    )
  ),
  constraint chk_journal_entry_purchase_link check (
    link_category is distinct from 'purchase'
    or purchase_order_id is not null
    or purchase_receipt_id is not null
    or purchase_invoice_id is not null
    or (
      purchase_order_id is null
      and purchase_receipt_id is null
      and purchase_invoice_id is null
    )
  ),
  constraint chk_journal_entry_sale_link check (
    link_category is distinct from 'sale'
    or dispatch_sales_invoice_id is not null
    or sales_order_id is not null
    or (
      dispatch_sales_invoice_id is null
      and sales_order_id is null
    )
  )
);

create index if not exists idx_journal_entries_supplier
  on public.journal_entries(supplier_id)
  where supplier_id is not null;

create index if not exists idx_journal_entries_customer
  on public.journal_entries(customer_id)
  where customer_id is not null;

create index if not exists idx_journal_entries_employee
  on public.journal_entries(employee_id)
  where employee_id is not null;

create index if not exists idx_journal_entries_transaction_date
  on public.journal_entries(transaction_date desc);

create index if not exists idx_journal_entries_created_at
  on public.journal_entries(created_at desc);


-- =============================================================================
-- Source: 20260513153000_credit_notes.sql
-- =============================================================================

create table if not exists public.credit_notes (
  id uuid primary key default gen_random_uuid(),
  cn_number text unique not null,
  credit_note_date date not null default current_date,
  customer_id uuid not null references public.customers(id),
  dispatch_sales_invoice_id uuid not null references public.dispatch_sales_invoices(id),
  customer_debit_note_number text,
  customer_debit_note_file_path text,
  customer_debit_note_file_name text,
  subtotal numeric(15,2) not null default 0,
  cgst_amount numeric(15,2) not null default 0,
  sgst_amount numeric(15,2) not null default 0,
  grand_total numeric(15,2) not null default 0,
  rounded_total numeric(15,2) not null default 0,
  total_qty numeric(14,3) not null default 0,
  amount_in_words text,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.credit_note_lines (
  id uuid primary key default gen_random_uuid(),
  credit_note_id uuid not null references public.credit_notes(id) on delete cascade,
  item_id uuid references public.items(id),
  sku text,
  item_name text not null,
  quantity numeric(14,3) not null check (quantity > 0),
  uom text,
  unit_price numeric(15,2) not null default 0,
  line_total numeric(15,2) not null default 0,
  hsn text,
  return_received boolean not null default false,
  sort_index integer not null default 0
);

create index if not exists idx_credit_notes_customer on public.credit_notes(customer_id);
create index if not exists idx_credit_notes_sales_invoice on public.credit_notes(dispatch_sales_invoice_id);
create index if not exists idx_credit_note_lines_note on public.credit_note_lines(credit_note_id);

alter table public.stock_entries
  add column if not exists credit_note_id uuid references public.credit_notes(id);

create index if not exists idx_stock_entries_credit_note
  on public.stock_entries(credit_note_id)
  where credit_note_id is not null;

alter type public.stock_entry_purpose add value if not exists 'credit_note_return';

alter table public.credit_notes enable row level security;
alter table public.credit_note_lines enable row level security;


-- --- platform_master_data ---
-- Platform master data
-- Data import/export, GST uniqueness, sequence sync.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260515120000_data_import_export_operations.sql
-- =============================================================================

create table if not exists public.data_import_export_operations (
  id uuid primary key default gen_random_uuid(),
  action text not null check (action in ('import', 'export')),
  segment text not null check (segment in ('suppliers', 'customers')),
  performed_by_user_id uuid not null references public.users(id) on delete restrict,
  employee_id uuid references public.employees(id) on delete set null,
  constraints jsonb,
  row_count integer,
  file_name text,
  status text not null default 'completed' check (status in ('completed', 'failed', 'pending')),
  error_message text,
  created_at timestamptz not null default now()
);

create index if not exists idx_data_import_export_operations_created_at
  on public.data_import_export_operations(created_at desc);

create index if not exists idx_data_import_export_operations_segment
  on public.data_import_export_operations(segment);


-- =============================================================================
-- Source: 20260518120000_suppliers_gst_number_unique.sql
-- =============================================================================

-- Enforce unique GST numbers for suppliers (domestic suppliers with a GST).
-- Null and blank GST values are allowed (e.g. international suppliers).
-- Comparison is case-insensitive and ignores leading/trailing whitespace.

create unique index if not exists uq_suppliers_gst_number
  on public.suppliers (lower(trim(gst_number)))
  where gst_number is not null and trim(gst_number) <> '';


-- =============================================================================
-- Source: 20260518140000_sync_sequence_floor.sql
-- =============================================================================

-- Keep sequence_registry in sync when codes were created before a scope was registered.

create or replace function public.sync_sequence_floor(p_scope text, p_floor integer)
returns void
language plpgsql
as $$
begin
  if p_floor is null or p_floor < 0 then
    return;
  end if;

  insert into public.sequence_registry (scope, last_value)
  values (p_scope, p_floor)
  on conflict (scope)
  do update set last_value = greatest(public.sequence_registry.last_value, excluded.last_value);
end;
$$;

-- Align supplier sequence with the highest existing SUP-xxxxx code.
do $$
declare
  v_max integer := 0;
  v_serial integer;
  r record;
begin
  for r in
    select supplier_code
    from public.suppliers
    where supplier_code is not null
      and supplier_code ~* '^SUP-[0-9]+$'
  loop
    v_serial := substring(r.supplier_code from 'SUP-([0-9]+)$')::integer;
    if v_serial > v_max then
      v_max := v_serial;
    end if;
  end loop;

  perform public.sync_sequence_floor('supplier', v_max);
end;
$$;


-- =============================================================================
-- Source: 20260518160000_customers_retail_gst_unique.sql
-- =============================================================================

-- Retail customer type and unique GSTIN (gst_number) for customers.

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'customers_customer_type_check'
  ) then
    alter table public.customers
      add constraint customers_customer_type_check
      check (
        customer_type is null
        or customer_type in ('oem', 'oe', 'distributor', 'export', 'ecommerce', 'retail')
      );
  else
    alter table public.customers drop constraint customers_customer_type_check;
    alter table public.customers
      add constraint customers_customer_type_check
      check (
        customer_type is null
        or customer_type in ('oem', 'oe', 'distributor', 'export', 'ecommerce', 'retail')
      );
  end if;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'customers_ecommerce_platform_check'
  ) then
    alter table public.customers
      add constraint customers_ecommerce_platform_check
      check (
        ecommerce_platform is null
        or ecommerce_platform in ('amazon', 'flipkart', 'direct')
      );
  end if;
end $$;

create unique index if not exists uq_customers_gst_number
  on public.customers (lower(trim(gst_number)))
  where gst_number is not null and trim(gst_number) <> '';


-- Update segment check constraint to support onboarding/import segments
alter table public.data_import_export_operations
  drop constraint if exists data_import_export_operations_segment_check;

alter table public.data_import_export_operations
  add constraint data_import_export_operations_segment_check
  check (segment in (
    'suppliers',
    'customers',
    'employees',
    'items',
    'sales_orders',
    'purchase_orders',
    'sales_invoices',
    'purchase_invoices',
    'inventories'
  ));
