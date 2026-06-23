-- =============================================================================
-- 01_inventory_hr_production.sql
-- Run order: 1 of 3
-- Inventory extensions, HR foundation, production operations
-- =============================================================================

-- --- inventory_extensions ---
-- Inventory extensions
-- Items FG category; stock entry soft-delete.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260410120000_add_items_fg_category.sql
-- =============================================================================

-- Finished-good product category (see FINISHED_GOOD_CATEGORIES in ERP-Backend).
ALTER TABLE public.items
  ADD COLUMN IF NOT EXISTS fg_category text;

COMMENT ON COLUMN public.items.fg_category IS 'Product category when item_type = finished_good; must match app allow-list.';

CREATE INDEX IF NOT EXISTS idx_items_fg_category ON public.items (fg_category)
  WHERE item_type = 'finished_good' AND fg_category IS NOT NULL;


-- =============================================================================
-- Source: 20260410140000_stock_entries_deleted_at.sql
-- =============================================================================

-- Soft-delete for stock entries (admin); inventory reversed in app before setting deleted_at.
ALTER TABLE public.stock_entries
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

COMMENT ON COLUMN public.stock_entries.deleted_at IS 'When set, stock effects were reversed; row kept for audit.';

CREATE INDEX IF NOT EXISTS idx_stock_entries_deleted_at ON public.stock_entries (deleted_at);


-- --- hr_and_production_foundation ---
-- HR and production foundation
-- Production lines, HR module, employee refactor, storage, workflows.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260424180000_create_production_lines.sql
-- =============================================================================

create table if not exists public.production_lines (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  line_incharge_id uuid not null references public.employees(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.production_line_items (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id) on delete cascade,
  item_id uuid not null references public.items(id),
  created_at timestamptz not null default now(),
  unique (production_line_id, item_id)
);

create index if not exists idx_production_lines_line_incharge_id
  on public.production_lines(line_incharge_id);

create index if not exists idx_production_line_items_line_id
  on public.production_line_items(production_line_id);

create index if not exists idx_production_line_items_item_id
  on public.production_line_items(item_id);

alter table public.production_lines enable row level security;
alter table public.production_line_items enable row level security;


-- =============================================================================
-- Source: 20260424193000_create_hr_module_tables.sql
-- =============================================================================

create table if not exists public.employees (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete restrict,
  employee_code text not null unique,
  department text,
  position text,
  hire_date date,
  salary numeric(12, 2) check (salary is null or salary >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id)
);

create table if not exists public.employee_attendance (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  attendance_date date not null,
  status text not null check (status in ('present', 'absent', 'half_day', 'leave')),
  check_in_at timestamptz,
  check_out_at timestamptz,
  overtime_hours numeric(6, 2) not null default 0 check (overtime_hours >= 0),
  notes text,
  created_at timestamptz not null default now(),
  unique (employee_id, attendance_date)
);

create table if not exists public.salary_slips (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  basic_salary numeric(12, 2) not null check (basic_salary >= 0),
  total_allowances numeric(12, 2) not null default 0 check (total_allowances >= 0),
  total_deductions numeric(12, 2) not null default 0 check (total_deductions >= 0),
  net_salary numeric(12, 2) not null check (net_salary >= 0),
  payment_status text not null default 'pending' check (payment_status in ('pending', 'paid', 'cancelled')),
  paid_on date,
  remarks text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (period_end >= period_start),
  unique (employee_id, period_start, period_end)
);

create table if not exists public.salary_slip_components (
  id uuid primary key default gen_random_uuid(),
  salary_slip_id uuid not null references public.salary_slips(id) on delete cascade,
  component_type text not null check (component_type in ('allowance', 'deduction')),
  label text not null,
  amount numeric(12, 2) not null check (amount >= 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_employees_user_id on public.employees(user_id);
create index if not exists idx_employee_attendance_employee_id on public.employee_attendance(employee_id);
create index if not exists idx_employee_attendance_date on public.employee_attendance(attendance_date);
create index if not exists idx_salary_slips_employee_id on public.salary_slips(employee_id);
create index if not exists idx_salary_slips_period on public.salary_slips(period_start, period_end);
create index if not exists idx_salary_slip_components_slip_id on public.salary_slip_components(salary_slip_id);

alter table public.employees enable row level security;
alter table public.employee_attendance enable row level security;
alter table public.salary_slips enable row level security;
alter table public.salary_slip_components enable row level security;

drop policy if exists employees_read_all on public.employees;
create policy employees_read_all
  on public.employees for select
  to authenticated
  using (true);

drop policy if exists employees_admin_insert on public.employees;
create policy employees_admin_insert
  on public.employees for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  );

drop policy if exists employees_admin_update on public.employees;
create policy employees_admin_update
  on public.employees for update
  to authenticated
  using (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  )
  with check (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  );

drop policy if exists employees_admin_delete on public.employees;
create policy employees_admin_delete
  on public.employees for delete
  to authenticated
  using (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  );

drop policy if exists employee_attendance_read_all on public.employee_attendance;
create policy employee_attendance_read_all
  on public.employee_attendance for select
  to authenticated
  using (true);

drop policy if exists employee_attendance_admin_write on public.employee_attendance;
create policy employee_attendance_admin_write
  on public.employee_attendance for all
  to authenticated
  using (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  )
  with check (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  );

drop policy if exists salary_slips_read_all on public.salary_slips;
create policy salary_slips_read_all
  on public.salary_slips for select
  to authenticated
  using (true);

drop policy if exists salary_slips_admin_write on public.salary_slips;
create policy salary_slips_admin_write
  on public.salary_slips for all
  to authenticated
  using (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  )
  with check (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  );

drop policy if exists salary_slip_components_read_all on public.salary_slip_components;
create policy salary_slip_components_read_all
  on public.salary_slip_components for select
  to authenticated
  using (true);

drop policy if exists salary_slip_components_admin_write on public.salary_slip_components;
create policy salary_slip_components_admin_write
  on public.salary_slip_components for all
  to authenticated
  using (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  )
  with check (
    exists (
      select 1
      from public.users u
      where u.auth_id = auth.uid()
        and u.role = 'admin'
    )
  );


-- =============================================================================
-- Source: 20260425122000_refactor_employees_standalone.sql
-- =============================================================================

create sequence if not exists public.employee_code_seq start with 1 increment by 1;

create or replace function public.generate_employee_code()
returns text
language plpgsql
as $$
begin
  return 'EMP' || lpad(nextval('public.employee_code_seq')::text, 6, '0');
end;
$$;

alter table public.employees
  alter column user_id drop not null;

alter table public.employees
  alter column employee_code set default public.generate_employee_code();

alter table public.employees
  add column if not exists full_name text,
  add column if not exists date_of_birth date,
  add column if not exists aadhar_card_path text,
  add column if not exists pan_card_path text,
  add column if not exists bank_proof_path text,
  add column if not exists date_of_hire date not null default current_date,
  add column if not exists salary_ctc numeric(12, 2) check (salary_ctc is null or salary_ctc >= 0),
  add column if not exists salary_in_hand numeric(12, 2) check (salary_in_hand is null or salary_in_hand >= 0),
  add column if not exists updated_at timestamptz not null default now();

alter table public.employees
  add constraint employees_salary_in_hand_lt_ctc
  check (salary_ctc is null or salary_in_hand is null or salary_in_hand < salary_ctc);

create index if not exists idx_employees_full_name on public.employees(full_name);
create index if not exists idx_employees_date_of_hire on public.employees(date_of_hire);

insert into storage.buckets (id, name, public)
values ('employee-documents', 'employee-documents', false)
on conflict (id) do nothing;


-- =============================================================================
-- Source: 20260425123000_employees_department_constraint.sql
-- =============================================================================

alter table public.employees
  drop constraint if exists employees_department_allowed;

alter table public.employees
  add constraint employees_department_allowed
  check (
    department is null or
    department in (
      'Sales',
      'Production',
      'Quality',
      'Store',
      'Dispatch',
      'Accounts',
      'Impex',
      'General Staff',
      'Human Resources',
      'Management'
    )
  );


-- =============================================================================
-- Source: 20260425124000_employee_documents_bucket_policies.sql
-- =============================================================================

insert into storage.buckets (id, name, public)
values ('employee-documents', 'employee-documents', false)
on conflict (id) do update set public = excluded.public;

drop policy if exists employee_docs_admin_read on storage.objects;
create policy employee_docs_admin_read
on storage.objects
for select
to authenticated
using (
  bucket_id = 'employee-documents'
  and exists (
    select 1
    from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
);

drop policy if exists employee_docs_admin_write on storage.objects;
create policy employee_docs_admin_write
on storage.objects
for all
to authenticated
using (
  bucket_id = 'employee-documents'
  and exists (
    select 1
    from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
)
with check (
  bucket_id = 'employee-documents'
  and exists (
    select 1
    from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
);


-- =============================================================================
-- Source: 20260425125500_employee_code_numeric_sequence.sql
-- =============================================================================

create or replace function public.generate_employee_code()
returns text
language plpgsql
as $$
begin
  return nextval('public.employee_code_seq')::text;
end;
$$;

with ordered as (
  select id, row_number() over (order by created_at, id) as rn
  from public.employees
)
update public.employees e
set employee_code = ordered.rn::text
from ordered
where e.id = ordered.id;

select setval(
  'public.employee_code_seq',
  coalesce((select max(employee_code::bigint) from public.employees), 0),
  true
);


-- =============================================================================
-- Source: 20260425134500_hr_status_workflow_contacts_bank_logs.sql
-- =============================================================================

alter table public.employees
  add column if not exists status text not null default 'active_employee',
  add column if not exists deboarded_at date;

alter table public.employees
  drop constraint if exists employees_status_allowed;

alter table public.employees
  add constraint employees_status_allowed
  check (status in ('active_employee', 'deboarded'));

create table if not exists public.employee_contacts (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  address text not null,
  phone_numbers text[] not null default '{}',
  email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (employee_id)
);

create table if not exists public.employee_bank_details (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  account_holder_name text not null,
  bank_name text not null,
  bank_branch text not null,
  ifsc_code text not null,
  account_number text not null,
  is_account_holder_different boolean not null default false,
  account_holder_aadhar_path text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (employee_id)
);

create table if not exists public.employee_status_requests (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  request_type text not null check (request_type in ('deboard', 'rehire')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  initiator_user_id uuid not null references public.users(id),
  reviewed_by_user_id uuid references public.users(id),
  reason_type text,
  reason_description text,
  effective_date date not null default current_date,
  payload jsonb not null default '{}'::jsonb,
  reviewed_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.employee_edit_logs (
  id uuid primary key default gen_random_uuid(),
  employee_id uuid not null references public.employees(id) on delete cascade,
  actor_user_id uuid not null references public.users(id),
  action text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_employee_status_requests_employee_id on public.employee_status_requests(employee_id);
create index if not exists idx_employee_status_requests_status on public.employee_status_requests(status);
create index if not exists idx_employee_edit_logs_employee_id on public.employee_edit_logs(employee_id);
create index if not exists idx_employee_edit_logs_created_at on public.employee_edit_logs(created_at desc);

alter table public.employee_contacts enable row level security;
alter table public.employee_bank_details enable row level security;
alter table public.employee_status_requests enable row level security;
alter table public.employee_edit_logs enable row level security;

drop policy if exists employee_contacts_read_all on public.employee_contacts;
create policy employee_contacts_read_all
on public.employee_contacts for select
to authenticated
using (true);

drop policy if exists employee_contacts_admin_write on public.employee_contacts;
create policy employee_contacts_admin_write
on public.employee_contacts for all
to authenticated
using (
  exists (
    select 1 from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
)
with check (
  exists (
    select 1 from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
);

drop policy if exists employee_bank_details_read_all on public.employee_bank_details;
create policy employee_bank_details_read_all
on public.employee_bank_details for select
to authenticated
using (true);

drop policy if exists employee_bank_details_admin_write on public.employee_bank_details;
create policy employee_bank_details_admin_write
on public.employee_bank_details for all
to authenticated
using (
  exists (
    select 1 from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
)
with check (
  exists (
    select 1 from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
);

drop policy if exists employee_status_requests_read_all on public.employee_status_requests;
create policy employee_status_requests_read_all
on public.employee_status_requests for select
to authenticated
using (true);

drop policy if exists employee_status_requests_write_all on public.employee_status_requests;
create policy employee_status_requests_write_all
on public.employee_status_requests for insert
to authenticated
with check (true);

drop policy if exists employee_status_requests_admin_update on public.employee_status_requests;
create policy employee_status_requests_admin_update
on public.employee_status_requests for update
to authenticated
using (
  exists (
    select 1 from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
)
with check (
  exists (
    select 1 from public.users u
    where u.auth_id = auth.uid()
      and u.role = 'admin'
  )
);

drop policy if exists employee_edit_logs_read_all on public.employee_edit_logs;
create policy employee_edit_logs_read_all
on public.employee_edit_logs for select
to authenticated
using (true);

drop policy if exists employee_edit_logs_insert_all on public.employee_edit_logs;
create policy employee_edit_logs_insert_all
on public.employee_edit_logs for insert
to authenticated
with check (true);


-- --- production_operations ---
-- Production operations
-- Shifts, BOM, planning, material issue, dispatch orders.
-- Consolidated from multiple timestamped migrations (see -- Source: comments below).


-- =============================================================================
-- Source: 20260425161000_production_shift_workflow.sql
-- =============================================================================

create table if not exists public.production_line_shifts (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id) on delete cascade,
  product_item_id uuid not null references public.items(id),
  sales_order_id uuid references public.sales_orders(id),
  shift_date date not null,
  shift_type text not null check (shift_type in ('day', 'night')),
  target_qty numeric(14, 3) not null check (target_qty >= 0),
  produced_qty numeric(14, 3) not null default 0 check (produced_qty >= 0),
  status text not null default 'in_progress' check (status in ('in_progress', 'ended', 'report_submitted')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  created_by uuid references public.users(id),
  terminated_by uuid references public.users(id),
  termination_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (production_line_id, shift_date, shift_type)
);

create unique index if not exists ux_production_line_shifts_one_active
  on public.production_line_shifts(production_line_id)
  where status = 'in_progress';

create index if not exists idx_production_line_shifts_line_date
  on public.production_line_shifts(production_line_id, shift_date desc, started_at desc);

create table if not exists public.production_shift_material_issues (
  id uuid primary key default gen_random_uuid(),
  production_shift_id uuid not null references public.production_line_shifts(id) on delete cascade,
  item_id uuid not null references public.items(id),
  opening_balance numeric(14, 3) not null default 0 check (opening_balance >= 0),
  new_issue_qty numeric(14, 3) not null default 0 check (new_issue_qty >= 0),
  total_qty numeric(14, 3) not null default 0 check (total_qty >= 0),
  issued_on date not null default current_date,
  created_at timestamptz not null default now(),
  unique (production_shift_id, item_id)
);

create index if not exists idx_production_shift_material_issues_shift
  on public.production_shift_material_issues(production_shift_id);

create table if not exists public.production_shift_logs (
  id uuid primary key default gen_random_uuid(),
  production_shift_id uuid not null references public.production_line_shifts(id) on delete cascade,
  produced_qty numeric(14, 3) not null check (produced_qty > 0),
  note text,
  logged_at timestamptz not null default now(),
  logged_by uuid references public.users(id),
  created_at timestamptz not null default now()
);

create index if not exists idx_production_shift_logs_shift
  on public.production_shift_logs(production_shift_id, logged_at desc);

create table if not exists public.production_shift_reports (
  id uuid primary key default gen_random_uuid(),
  production_shift_id uuid not null references public.production_line_shifts(id) on delete cascade,
  item_produced_id uuid not null references public.items(id),
  qty_produced numeric(14, 3) not null check (qty_produced >= 0),
  rejection_qty numeric(14, 3) not null default 0 check (rejection_qty >= 0),
  submitted_at timestamptz not null default now(),
  submitted_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  unique (production_shift_id)
);

create table if not exists public.production_shift_report_materials (
  id uuid primary key default gen_random_uuid(),
  production_shift_report_id uuid not null references public.production_shift_reports(id) on delete cascade,
  item_id uuid not null references public.items(id),
  reserved_at_line_qty numeric(14, 3) not null default 0 check (reserved_at_line_qty >= 0),
  submitted_to_store_qty numeric(14, 3) not null default 0 check (submitted_to_store_qty >= 0),
  created_at timestamptz not null default now(),
  unique (production_shift_report_id, item_id)
);

create index if not exists idx_production_shift_report_materials_report
  on public.production_shift_report_materials(production_shift_report_id);

alter table public.production_line_shifts enable row level security;
alter table public.production_shift_material_issues enable row level security;
alter table public.production_shift_logs enable row level security;
alter table public.production_shift_reports enable row level security;
alter table public.production_shift_report_materials enable row level security;

drop policy if exists production_line_shifts_read_all on public.production_line_shifts;
create policy production_line_shifts_read_all
  on public.production_line_shifts for select
  to authenticated
  using (true);

drop policy if exists production_line_shifts_write_admin_production on public.production_line_shifts;
create policy production_line_shifts_write_admin_production
  on public.production_line_shifts for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

drop policy if exists production_shift_material_issues_read_all on public.production_shift_material_issues;
create policy production_shift_material_issues_read_all
  on public.production_shift_material_issues for select
  to authenticated
  using (true);

drop policy if exists production_shift_material_issues_write_admin_production on public.production_shift_material_issues;
create policy production_shift_material_issues_write_admin_production
  on public.production_shift_material_issues for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

drop policy if exists production_shift_logs_read_all on public.production_shift_logs;
create policy production_shift_logs_read_all
  on public.production_shift_logs for select
  to authenticated
  using (true);

drop policy if exists production_shift_logs_write_admin_production on public.production_shift_logs;
create policy production_shift_logs_write_admin_production
  on public.production_shift_logs for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

drop policy if exists production_shift_reports_read_all on public.production_shift_reports;
create policy production_shift_reports_read_all
  on public.production_shift_reports for select
  to authenticated
  using (true);

drop policy if exists production_shift_reports_write_admin_production on public.production_shift_reports;
create policy production_shift_reports_write_admin_production
  on public.production_shift_reports for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

drop policy if exists production_shift_report_materials_read_all on public.production_shift_report_materials;
create policy production_shift_report_materials_read_all
  on public.production_shift_report_materials for select
  to authenticated
  using (true);

drop policy if exists production_shift_report_materials_write_admin_production on public.production_shift_report_materials;
create policy production_shift_report_materials_write_admin_production
  on public.production_shift_report_materials for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );


-- =============================================================================
-- Source: 20260425174500_shift_report_closing_balance_and_issue_events.sql
-- =============================================================================

alter table public.production_shift_report_materials
  add column if not exists closing_balance_qty numeric(14, 3) not null default 0 check (closing_balance_qty >= 0);

alter table public.production_shift_report_materials
  drop constraint if exists production_shift_report_materials_closing_balance_match;

alter table public.production_shift_report_materials
  add constraint production_shift_report_materials_closing_balance_match
  check (closing_balance_qty = reserved_at_line_qty + submitted_to_store_qty);

alter table public.production_shift_material_issues
  drop constraint if exists production_shift_material_issues_production_shift_id_item_id_key;


-- =============================================================================
-- Source: 20260427150000_extend_bom_for_inventory_ui.sql
-- =============================================================================

create sequence if not exists public.bom_code_seq start with 1 increment by 1;

create or replace function public.generate_bom_code()
returns text
language plpgsql
as $$
declare
  next_no bigint;
begin
  next_no := nextval('public.bom_code_seq');
  return 'BOM-' || lpad(next_no::text, 6, '0');
end;
$$;

alter table public.bom_headers
  add column if not exists bom_code text;

alter table public.bom_headers
  add column if not exists description text;

alter table public.bom_headers
  add column if not exists output_quantity numeric(14, 3) not null default 1 check (output_quantity > 0);

alter table public.bom_headers
  add column if not exists output_uom text not null default 'pcs';

alter table public.bom_headers
  add column if not exists is_default boolean not null default false;

update public.bom_headers
set bom_code = public.generate_bom_code()
where bom_code is null;

alter table public.bom_headers
  alter column bom_code set default public.generate_bom_code();

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'bom_headers_bom_code_unique'
      and conrelid = 'public.bom_headers'::regclass
  ) then
    alter table public.bom_headers
      add constraint bom_headers_bom_code_unique unique (bom_code);
  end if;
end $$;

create unique index if not exists ux_bom_headers_default_active_per_item
  on public.bom_headers(parent_item_id)
  where is_default = true and is_active = true;

alter table public.bom_lines
  add column if not exists component_name text;

alter table public.bom_lines
  add column if not exists uom text;

alter table public.bom_lines
  add column if not exists unit_cost numeric(14, 3);

update public.bom_lines bl
set component_name = i.name
from public.items i
where bl.component_item_id = i.id
  and bl.component_name is null;

update public.bom_lines bl
set uom = i.uom
from public.items i
where bl.component_item_id = i.id
  and bl.uom is null;

update public.bom_lines bl
set unit_cost = coalesce(i.cost_per_unit, i.standard_cost, 0)
from public.items i
where bl.component_item_id = i.id
  and bl.unit_cost is null;


-- =============================================================================
-- Source: 20260502120000_sales_work_dispatch_reservations.sql
-- =============================================================================

-- Sales ↔ multiple work orders per SO line, component reservations, ready-to-ship qty.

alter table public.work_orders
  add column if not exists sales_order_line_id uuid references public.sales_order_lines(id) on delete set null;

alter table public.work_orders
  add column if not exists wo_sub_index int;

alter table public.work_orders
  add column if not exists created_by uuid references public.users(id);

comment on column public.work_orders.sales_order_line_id is 'SO line this WO was created for (finished good line).';

comment on column public.work_orders.wo_sub_index is 'Suffix N for WO-YYYY-NNNNN-NNN within the parent sales order sequence_base.';

alter table public.work_order_lines
  add column if not exists qty_ready_to_ship numeric(14, 3) not null default 0;

alter table public.work_order_lines
  add constraint work_order_lines_qty_ready_nonnegative
  check (qty_ready_to_ship >= 0);

create table if not exists public.work_order_component_reservations (
  id uuid primary key default gen_random_uuid(),
  work_order_id uuid not null references public.work_orders(id) on delete cascade,
  item_id uuid not null references public.items(id),
  qty_reserved numeric(14, 3) not null check (qty_reserved > 0),
  qty_released numeric(14, 3) not null default 0 check (qty_released >= 0 and qty_released <= qty_reserved),
  created_at timestamptz not null default now(),
  unique (work_order_id, item_id)
);

create index if not exists idx_wocr_work_order on public.work_order_component_reservations(work_order_id);
create index if not exists idx_wocr_item on public.work_order_component_reservations(item_id);

comment on table public.work_order_component_reservations is
  'Unrealised RM reservation per WO+component; qty_released increases on stock issue from store.';


-- =============================================================================
-- Source: 20260502140000_sales_orders_order_date.sql
-- =============================================================================

-- Commercial order date on sales orders (may differ from created_at for backdated entries).

alter table public.sales_orders
  add column if not exists order_date timestamptz;

comment on column public.sales_orders.order_date is
  'Calendar order date; API allows today minus up to 7 days through today. Stored as timestamptz (noon UTC for the civil date).';

update public.sales_orders
set order_date = coalesce(order_date, created_at, now())
where order_date is null;

alter table public.sales_orders
  alter column order_date set default now();

alter table public.sales_orders
  alter column order_date set not null;


-- =============================================================================
-- Source: 20260502150000_production_lines_line_type.sql
-- =============================================================================

-- Distinguish manufacturing (production) lines from assembly lines.

alter table public.production_lines
  add column if not exists line_type text;

update public.production_lines
set line_type = 'production'
where line_type is null
   or trim(line_type) = ''
   or line_type not in ('production', 'assembly');

alter table public.production_lines
  alter column line_type set default 'production';

alter table public.production_lines
  alter column line_type set not null;

alter table public.production_lines
  drop constraint if exists production_lines_line_type_check;

alter table public.production_lines
  add constraint production_lines_line_type_check
  check (line_type in ('production', 'assembly'));

comment on column public.production_lines.line_type is
  'production = production line (manufacturing); assembly = assembly line.';


-- =============================================================================
-- Source: 20260505162000_planning_tasks.sql
-- =============================================================================

create table if not exists public.production_planning_tasks (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.items(id),
  production_line_id uuid not null references public.production_lines(id),
  shift_type text not null check (shift_type in ('day', 'night')),
  qty numeric(14,3) not null check (qty > 0),
  planned_date date null,
  created_by uuid null references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz null
);

create index if not exists idx_planning_tasks_planned_date
  on public.production_planning_tasks(planned_date)
  where deleted_at is null;

create index if not exists idx_planning_tasks_item_id
  on public.production_planning_tasks(item_id)
  where deleted_at is null;

create index if not exists idx_planning_tasks_line_id
  on public.production_planning_tasks(production_line_id)
  where deleted_at is null;

create unique index if not exists ux_planning_tasks_one_pending_per_creator
  on public.production_planning_tasks(created_by)
  where deleted_at is null
    and planned_date is null
    and created_by is not null;

alter table public.production_planning_tasks enable row level security;

drop policy if exists planning_tasks_read_all on public.production_planning_tasks;
create policy planning_tasks_read_all
  on public.production_planning_tasks for select
  using (auth.uid() is not null and deleted_at is null);

drop policy if exists planning_tasks_write_admin_prod on public.production_planning_tasks;
create policy planning_tasks_write_admin_prod
  on public.production_planning_tasks for all
  using (
    exists (
      select 1
      from public.users u
      where u.id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1
      from public.users u
      where u.id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );


-- =============================================================================
-- Source: 20260505195000_shift_products_and_material_issue_requests.sql
-- =============================================================================

-- 1) Shift-level produced-item lines (multi-item start shift support)
create table if not exists public.production_shift_products (
  id uuid primary key default gen_random_uuid(),
  production_shift_id uuid not null references public.production_line_shifts(id) on delete cascade,
  item_id uuid not null references public.items(id),
  target_qty numeric(14,3) not null check (target_qty > 0),
  produced_qty numeric(14,3) not null default 0 check (produced_qty >= 0),
  created_at timestamptz not null default now(),
  unique (production_shift_id, item_id)
);

create index if not exists idx_shift_products_shift
  on public.production_shift_products(production_shift_id);

alter table public.production_shift_products enable row level security;

drop policy if exists production_shift_products_read_all on public.production_shift_products;
create policy production_shift_products_read_all
  on public.production_shift_products for select
  to authenticated
  using (true);

drop policy if exists production_shift_products_write_admin_production on public.production_shift_products;
create policy production_shift_products_write_admin_production
  on public.production_shift_products for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

-- 2) Material issue requests (raised from start-shift screen)
create table if not exists public.material_issue_requests (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id),
  shift_date date not null,
  shift_type text not null check (shift_type in ('day', 'night')),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  notes text null,
  requested_by uuid references public.users(id),
  requested_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.material_issue_request_lines (
  id uuid primary key default gen_random_uuid(),
  material_issue_request_id uuid not null references public.material_issue_requests(id) on delete cascade,
  item_id uuid not null references public.items(id),
  quantity numeric(14,3) not null check (quantity > 0),
  created_at timestamptz not null default now(),
  unique (material_issue_request_id, item_id)
);

create index if not exists idx_mir_status_date
  on public.material_issue_requests(status, shift_date desc, requested_at desc);

create index if not exists idx_mir_lines_request
  on public.material_issue_request_lines(material_issue_request_id);

alter table public.material_issue_requests enable row level security;
alter table public.material_issue_request_lines enable row level security;

drop policy if exists mir_read_all on public.material_issue_requests;
create policy mir_read_all
  on public.material_issue_requests for select
  to authenticated
  using (true);

drop policy if exists mir_write_admin_production on public.material_issue_requests;
create policy mir_write_admin_production
  on public.material_issue_requests for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

drop policy if exists mir_lines_read_all on public.material_issue_request_lines;
create policy mir_lines_read_all
  on public.material_issue_request_lines for select
  to authenticated
  using (true);

drop policy if exists mir_lines_write_admin_production on public.material_issue_request_lines;
create policy mir_lines_write_admin_production
  on public.material_issue_request_lines for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

-- 3) sales_order_id is now redundant for shift start flow
alter table public.production_line_shifts
  drop column if exists sales_order_id;


-- =============================================================================
-- Source: 20260505204500_production_line_materials_ledger.sql
-- =============================================================================

-- Material currently held at each production line.
create table if not exists public.production_line_materials (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id) on delete cascade,
  item_id uuid not null references public.items(id),
  qty_on_hand numeric(14,3) not null default 0 check (qty_on_hand >= 0),
  updated_at timestamptz not null default now(),
  unique (production_line_id, item_id)
);

create index if not exists idx_line_materials_line
  on public.production_line_materials(production_line_id);

alter table public.production_line_materials enable row level security;

drop policy if exists line_materials_read_all on public.production_line_materials;
create policy line_materials_read_all
  on public.production_line_materials for select
  to authenticated
  using (true);

drop policy if exists line_materials_write_admin_production on public.production_line_materials;
create policy line_materials_write_admin_production
  on public.production_line_materials for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

-- Track material wastage at shift close.
alter table public.production_shift_report_materials
  add column if not exists wastage_qty numeric(14,3) not null default 0 check (wastage_qty >= 0);


-- =============================================================================
-- Source: 20260506121000_material_issue_requests_numbering_issue_flow_and_line_material_tx.sql
-- =============================================================================

-- Material Issue Requests: numbering + issuance flow.
-- Also adds line material transaction log and links stock entries to MIR.

-- 1) Material issue request header enhancements
alter table public.material_issue_requests
  add column if not exists request_number text,
  add column if not exists requested_by_name text,
  add column if not exists issued_by uuid references public.users(id),
  add column if not exists issued_at timestamptz;

create unique index if not exists ux_mir_request_number
  on public.material_issue_requests(request_number)
  where request_number is not null;

create index if not exists idx_mir_line_date_shift
  on public.material_issue_requests(production_line_id, shift_date desc, shift_type, requested_at desc);

-- Expand status check to include 'issued'
do $$
declare
  c_name text;
begin
  select c.conname into c_name
  from pg_constraint c
  join pg_class t on t.oid = c.conrelid
  join pg_namespace n on n.oid = t.relnamespace
  where n.nspname = 'public'
    and t.relname = 'material_issue_requests'
    and c.contype = 'c'
    and pg_get_constraintdef(c.oid) ilike '%status%in%';

  if c_name is not null then
    execute format('alter table public.material_issue_requests drop constraint %I', c_name);
  end if;
end $$;

alter table public.material_issue_requests
  add constraint material_issue_requests_status_check
  check (status in ('pending', 'approved', 'rejected', 'issued'));

-- 2) Material issue request line issuance fields
alter table public.material_issue_request_lines
  add column if not exists issued_qty numeric(14,3) not null default 0 check (issued_qty >= 0);

-- 3) Link stock entries (optional) to material issue request
alter table public.stock_entries
  add column if not exists material_issue_request_id uuid references public.material_issue_requests(id);

create index if not exists idx_stock_entries_mir
  on public.stock_entries(material_issue_request_id);

-- 4) Line material transaction log for auditability
create table if not exists public.production_line_material_transactions (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id) on delete cascade,
  item_id uuid not null references public.items(id),
  qty_delta numeric(14,3) not null,
  reason text not null check (
    reason in (
      'material_issue_request_credit',
      'material_issue_issue_credit',
      'shift_end_production_credit',
      'shift_end_raw_adjust',
      'manual_adjust'
    )
  ),
  source_type text null,
  source_id uuid null,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);

create index if not exists idx_line_mat_tx_line_time
  on public.production_line_material_transactions(production_line_id, created_at desc);

create index if not exists idx_line_mat_tx_item_time
  on public.production_line_material_transactions(item_id, created_at desc);

alter table public.production_line_material_transactions enable row level security;

drop policy if exists line_mat_tx_read_all on public.production_line_material_transactions;
create policy line_mat_tx_read_all
  on public.production_line_material_transactions for select
  to authenticated
  using (true);

drop policy if exists line_mat_tx_write_admin_production on public.production_line_material_transactions;
create policy line_mat_tx_write_admin_production
  on public.production_line_material_transactions for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  );



-- =============================================================================
-- Source: 20260506122500_material_issue_requests_actor_names.sql
-- =============================================================================

-- Store immutable actor display names on MIR for audit logs.

alter table public.material_issue_requests
  add column if not exists issued_by_name text,
  add column if not exists denied_by uuid references public.users(id),
  add column if not exists denied_by_name text,
  add column if not exists denied_at timestamptz;

create index if not exists idx_mir_denied_at
  on public.material_issue_requests(denied_at desc);

-- Standardize MIR numbering nomenclature.
-- Old: MIR-YYYY-00001
-- New: MIREQ-YYYY-00001

update public.material_issue_requests
set request_number = regexp_replace(request_number, '^MIR-', 'MIREQ-')
where request_number like 'MIR-%';



-- =============================================================================
-- Source: 20260506125500_issue_mir_rpc_balance_row_lock_fix.sql
-- =============================================================================

-- Fix MIR issue RPC to avoid false negative-stock failures by:
-- 1) Seeding inventory_balances rows for all issued items
-- 2) Locking those rows during validation/issue

create or replace function public.issue_material_issue_request(
  p_request_id uuid,
  p_actor_user_id uuid,
  p_actor_name text,
  p_lines jsonb
) returns uuid
language plpgsql
as $$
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

  -- Ensure a balance row exists for each item before trigger-based debits.
  insert into public.inventory_balances (item_id, qty_on_hand, updated_at)
  select distinct x.item_id, 0, now()
  from jsonb_to_recordset(p_lines) as x(item_id uuid, qty_to_issue numeric)
  on conflict (item_id) do nothing;

  -- Validate each item qty against requested and lock on-hand row per item.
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
    where ib.item_id = v_line.item_id
    for update;

    v_on_hand := coalesce(v_on_hand, 0);
    if v_line.qty_to_issue > v_on_hand then
      raise exception 'INSUFFICIENT_STOCK:%', v_line.item_id;
    end if;
  end loop;

  v_year := extract(year from now())::int;
  v_root := public.next_sequence(format('se:mir:%s', v_year));
  v_sequence_base := format('%s-%s', v_year, lpad(v_root::text, 5, '0'));
  v_sub := public.next_sequence(format('se:%s', v_sequence_base));
  v_se_number := format('SE-%s-%s', v_sequence_base, lpad(v_sub::text, 3, '0'));

  insert into public.stock_entries (
    se_number,
    purpose,
    sequence_base,
    sub_index,
    store_employee_name,
    notes,
    created_by,
    material_issue_request_id
  ) values (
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

  insert into public.stock_entry_lines (stock_entry_id, item_id, quantity, direction)
  select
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
    production_line_id, item_id, qty_delta, reason, source_type, source_id, created_by
  )
  select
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
$$;



-- =============================================================================
-- Source: 20260506130500_fix_apply_stock_line_outflow_nonnegative.sql
-- =============================================================================

-- Root-cause fix:
-- Existing apply_stock_line() inserts negative qty_on_hand for outflow rows,
-- which violates inventory_balances.chk_qty_nonneg before ON CONFLICT update path.
-- This version handles outflow via UPDATE ... WHERE qty_on_hand >= qty.

create or replace function public.apply_stock_line()
 returns trigger
 language plpgsql
as $function$
declare
  v_delta numeric(18, 4);
  v_item uuid;
  v_se uuid;
  v_uid uuid;
  v_new_bal numeric(18, 4);
begin
  v_item := new.item_id;
  v_se := new.stock_entry_id;
  select created_by into v_uid from public.stock_entries where id = v_se;

  if new.direction = 'in' then
    v_delta := new.quantity;
    insert into public.inventory_balances (item_id, qty_on_hand)
    values (v_item, v_delta)
    on conflict (item_id) do update
    set qty_on_hand = public.inventory_balances.qty_on_hand + v_delta,
        updated_at = now()
    returning qty_on_hand into v_new_bal;
  else
    v_delta := -new.quantity;
    update public.inventory_balances
    set qty_on_hand = public.inventory_balances.qty_on_hand - new.quantity,
        updated_at = now()
    where item_id = v_item
      and public.inventory_balances.qty_on_hand >= new.quantity
    returning qty_on_hand into v_new_bal;

    if not found then
      raise exception 'Insufficient inventory for item %', v_item;
    end if;
  end if;

  if v_new_bal is null then
    select qty_on_hand into v_new_bal
    from public.inventory_balances
    where item_id = v_item;
  end if;

  if v_new_bal < 0 then
    raise exception 'Negative inventory not allowed for item %', v_item;
  end if;

  insert into public.stock_ledger (
    item_id, qty_delta, ref_type, ref_id, stock_entry_id, stock_entry_line_id, created_by
  )
  values (
    v_item, v_delta, 'stock_entry', v_se, v_se, new.id, v_uid
  );

  return new;
end;
$function$;



-- =============================================================================
-- Source: 20260506133500_shift_report_materials_closing_balance_constraint_v2.sql
-- =============================================================================

-- Align shift report material constraint with new model:
-- "Balance Material" now captures only closing balance.
-- Keep backward compatibility for old payloads.

alter table public.production_shift_report_materials
  drop constraint if exists production_shift_report_materials_closing_balance_match;

alter table public.production_shift_report_materials
  add constraint production_shift_report_materials_closing_balance_match
  check (
    -- New model: UI sends only closing balance (other columns are 0).
    (
      coalesce(reserved_at_line_qty, 0) = 0
      and coalesce(submitted_to_store_qty, 0) = 0
      and coalesce(wastage_qty, 0) >= 0
      and coalesce(closing_balance_qty, 0) >= 0
    )
    or
    -- Legacy model compatibility.
    (
      abs(
        coalesce(closing_balance_qty, 0) - (
          coalesce(reserved_at_line_qty, 0)
          + coalesce(submitted_to_store_qty, 0)
          + coalesce(wastage_qty, 0)
        )
      ) < 0.0005
    )
  );



-- =============================================================================
-- Source: 20260506134000_line_rejection_material_balances.sql
-- =============================================================================

-- Track rejection output at line separately from usable material-at-hand.

create table if not exists public.production_line_rejection_materials (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id) on delete cascade,
  item_id uuid not null references public.items(id),
  qty_on_hand numeric(14,3) not null default 0 check (qty_on_hand >= 0),
  updated_at timestamptz not null default now(),
  unique (production_line_id, item_id)
);

create index if not exists idx_line_rejection_materials_line
  on public.production_line_rejection_materials(production_line_id);

alter table public.production_line_rejection_materials enable row level security;

drop policy if exists line_rejection_materials_read_all on public.production_line_rejection_materials;
create policy line_rejection_materials_read_all
  on public.production_line_rejection_materials for select
  to authenticated
  using (true);

drop policy if exists line_rejection_materials_write_admin_production on public.production_line_rejection_materials;
create policy line_rejection_materials_write_admin_production
  on public.production_line_rejection_materials for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );



-- =============================================================================
-- Source: 20260506143000_material_deposit_requests.sql
-- =============================================================================

-- Deposit requests (line material at hand -> store stock).

create table if not exists public.material_deposit_requests (
  id uuid primary key default gen_random_uuid(),
  request_number text unique not null,
  production_line_id uuid not null references public.production_lines(id),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  notes text null,
  requested_by uuid references public.users(id),
  requested_by_name text,
  requested_at timestamptz not null default now(),
  approved_by uuid references public.users(id),
  approved_by_name text,
  approved_at timestamptz,
  rejected_by uuid references public.users(id),
  rejected_by_name text,
  rejected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.material_deposit_request_lines (
  id uuid primary key default gen_random_uuid(),
  material_deposit_request_id uuid not null references public.material_deposit_requests(id) on delete cascade,
  item_id uuid not null references public.items(id),
  quantity numeric(14,3) not null check (quantity > 0),
  approved_qty numeric(14,3) not null default 0 check (approved_qty >= 0),
  created_at timestamptz not null default now(),
  unique (material_deposit_request_id, item_id)
);

create index if not exists idx_mdreq_status_time
  on public.material_deposit_requests(status, requested_at desc);

create index if not exists idx_mdreq_line
  on public.material_deposit_requests(production_line_id, requested_at desc);

alter table public.material_deposit_requests enable row level security;
alter table public.material_deposit_request_lines enable row level security;

drop policy if exists mdreq_read_all on public.material_deposit_requests;
create policy mdreq_read_all
  on public.material_deposit_requests for select
  to authenticated
  using (true);

drop policy if exists mdreq_write_admin_prod_store on public.material_deposit_requests;
create policy mdreq_write_admin_prod_store
  on public.material_deposit_requests for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  );

drop policy if exists mdreq_lines_read_all on public.material_deposit_request_lines;
create policy mdreq_lines_read_all
  on public.material_deposit_request_lines for select
  to authenticated
  using (true);

drop policy if exists mdreq_lines_write_admin_prod_store on public.material_deposit_request_lines;
create policy mdreq_lines_write_admin_prod_store
  on public.material_deposit_request_lines for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  );

alter table public.stock_entries
  add column if not exists material_deposit_request_id uuid references public.material_deposit_requests(id);

create index if not exists idx_stock_entries_mdreq
  on public.stock_entries(material_deposit_request_id);



-- =============================================================================
-- Source: 20260506155000_line_wastage_and_scrap_logs.sql
-- =============================================================================

-- Replace finished-good rejection flow with raw-material wastage tracking.

create table if not exists public.production_line_wastage_materials (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id) on delete cascade,
  item_id uuid not null references public.items(id),
  qty_on_hand numeric(14,3) not null default 0 check (qty_on_hand >= 0),
  updated_at timestamptz not null default now(),
  unique (production_line_id, item_id)
);

create index if not exists idx_line_wastage_materials_line
  on public.production_line_wastage_materials(production_line_id);

alter table public.production_line_wastage_materials enable row level security;

drop policy if exists line_wastage_materials_read_all on public.production_line_wastage_materials;
create policy line_wastage_materials_read_all
  on public.production_line_wastage_materials for select
  to authenticated
  using (true);

drop policy if exists line_wastage_materials_write_admin_production on public.production_line_wastage_materials;
create policy line_wastage_materials_write_admin_production
  on public.production_line_wastage_materials for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production')
    )
  );

alter table public.material_deposit_request_lines
  add column if not exists source_bucket text not null default 'normal'
  check (source_bucket in ('normal', 'wastage'));

create table if not exists public.inventory_scrap_logs (
  id uuid primary key default gen_random_uuid(),
  production_line_id uuid not null references public.production_lines(id),
  item_id uuid not null references public.items(id),
  quantity numeric(14,3) not null check (quantity > 0),
  stock_entry_id uuid references public.stock_entries(id),
  material_deposit_request_id uuid references public.material_deposit_requests(id),
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);

create index if not exists idx_inventory_scrap_logs_created_at
  on public.inventory_scrap_logs(created_at desc);

create index if not exists idx_inventory_scrap_logs_item
  on public.inventory_scrap_logs(item_id, created_at desc);

alter table public.inventory_scrap_logs enable row level security;

drop policy if exists inventory_scrap_logs_read_all on public.inventory_scrap_logs;
create policy inventory_scrap_logs_read_all
  on public.inventory_scrap_logs for select
  to authenticated
  using (true);

drop policy if exists inventory_scrap_logs_write_admin_production_store on public.inventory_scrap_logs;
create policy inventory_scrap_logs_write_admin_production_store
  on public.inventory_scrap_logs for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'production', 'store')
    )
  );


-- =============================================================================
-- Source: 20260506184500_dispatch_orders.sql
-- =============================================================================

create table if not exists public.dispatch_orders (
  id uuid primary key default gen_random_uuid(),
  do_number text unique,
  sequence_base text,
  sub_index integer,
  sales_order_id uuid not null references public.sales_orders(id),
  sales_order_number text,
  sales_order_status text,
  customer_id uuid references public.customers(id),
  customer_name text,
  order_date timestamptz,
  status text not null default 'awaiting_invoice' check (
    status in (
      'awaiting_invoice',
      'awaiting_approval',
      'waiting_to_dispatch',
      'sent',
      'dispatched',
      'rejected_by_admin'
    )
  ),
  generated_by uuid references public.users(id),
  generated_by_name text,
  rejected_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.dispatch_order_lines (
  id uuid primary key default gen_random_uuid(),
  dispatch_order_id uuid not null references public.dispatch_orders(id) on delete cascade,
  sales_order_line_id uuid references public.sales_order_lines(id),
  item_id uuid not null references public.items(id),
  item_sku text,
  item_name text,
  qty_ordered numeric(14,3) not null default 0 check (qty_ordered >= 0),
  qty_shipped numeric(14,3) not null default 0 check (qty_shipped >= 0),
  qty_in_stock numeric(14,3) not null default 0 check (qty_in_stock >= 0),
  qty_to_dispatch numeric(14,3) not null check (qty_to_dispatch > 0),
  unit_price numeric(14,3) not null default 0 check (unit_price >= 0),
  created_at timestamptz not null default now()
);

create index if not exists idx_dispatch_orders_status_created
  on public.dispatch_orders(status, created_at desc);

create index if not exists idx_dispatch_orders_so
  on public.dispatch_orders(sales_order_id, created_at desc);

create index if not exists idx_dispatch_orders_sequence
  on public.dispatch_orders(sequence_base, sub_index);

create index if not exists idx_dispatch_order_lines_dispatch
  on public.dispatch_order_lines(dispatch_order_id);

alter table public.dispatch_orders enable row level security;
alter table public.dispatch_order_lines enable row level security;

drop policy if exists dispatch_orders_read_all on public.dispatch_orders;
create policy dispatch_orders_read_all
  on public.dispatch_orders for select
  to authenticated
  using (true);

drop policy if exists dispatch_orders_write_admin_sales_store on public.dispatch_orders;
create policy dispatch_orders_write_admin_sales_store
  on public.dispatch_orders for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'sales', 'store')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'sales', 'store')
    )
  );

drop policy if exists dispatch_order_lines_read_all on public.dispatch_order_lines;
create policy dispatch_order_lines_read_all
  on public.dispatch_order_lines for select
  to authenticated
  using (true);

drop policy if exists dispatch_order_lines_write_admin_sales_store on public.dispatch_order_lines;
create policy dispatch_order_lines_write_admin_sales_store
  on public.dispatch_order_lines for all
  to authenticated
  using (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'sales', 'store')
    )
  )
  with check (
    exists (
      select 1 from public.users u
      where u.auth_id = auth.uid()
        and u.role in ('admin', 'sales', 'store')
    )
  );


-- =============================================================================
-- Source: 20260506191500_dispatch_order_numbering.sql
-- =============================================================================

alter table public.dispatch_orders
  add column if not exists do_number text;

alter table public.dispatch_orders
  add column if not exists sequence_base text;

alter table public.dispatch_orders
  add column if not exists sub_index integer;

create unique index if not exists ux_dispatch_orders_do_number
  on public.dispatch_orders(do_number)
  where do_number is not null;

create index if not exists idx_dispatch_orders_sequence
  on public.dispatch_orders(sequence_base, sub_index);

