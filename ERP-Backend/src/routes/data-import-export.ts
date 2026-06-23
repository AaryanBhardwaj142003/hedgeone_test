import { Router, type Response } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import {
  buildExportCsv,
  buildSampleCsv,
  type DataSegment,
  resolveEmployeeId,
} from '../services/dataImportExport.js'
import {
  formatCustomerImportErrors,
  formatCustomerImportSkips,
  importCustomersFromRows,
  parseCustomerImportBuffer,
} from '../services/customerImport.js'
import {
  formatEmployeeImportErrors,
  formatEmployeeImportSkips,
  importEmployeesFromRows,
  parseEmployeeImportBuffer,
} from '../services/employeeImport.js'
import {
  formatItemImportErrors,
  formatItemImportSkips,
  importItemsFromRows,
  parseItemImportBuffer,
} from '../services/itemImport.js'
import {
  formatSupplierImportErrors,
  formatSupplierImportSkips,
  importSuppliersFromRows,
  parseSupplierImportBuffer,
} from '../services/supplierImport.js'

export const dataImportExportRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })

const segmentSchema = z.enum(['suppliers', 'customers', 'employees', 'items'])

const supplierConstraintsSchema = z.object({
  supplier_type: z.enum(['domestic', 'international', 'all']).optional(),
  supplier_country: z.string().optional(),
  has_gst: z.enum(['yes', 'no', 'all']).optional(),
})

const customerConstraintsSchema = z.object({
  customer_type: z
    .enum(['oem', 'oe', 'distributor', 'export', 'ecommerce', 'retail', 'all'])
    .optional(),
  ecommerce_platform: z.enum(['amazon', 'flipkart', 'direct', 'all']).optional(),
})

const employeeConstraintsSchema = z.object({
  department: z.string().optional(),
  status: z.enum(['active_employee', 'deboarded', 'all']).optional(),
})

const itemConstraintsSchema = z.object({
  item_type: z
    .enum(['finished_good', 'semi_finished', 'raw_material', 'packaging', 'service', 'all'])
    .optional(),
  is_active: z.enum(['yes', 'no', 'all']).optional(),
})

const exportBodySchema = z.object({
  segment: segmentSchema,
  constraints: z
    .union([
      supplierConstraintsSchema,
      customerConstraintsSchema,
      employeeConstraintsSchema,
      itemConstraintsSchema,
    ])
    .optional(),
})

function sampleFileName(segment: DataSegment): string {
  if (segment === 'suppliers') return 'Import_suppliers_format.csv'
  if (segment === 'customers') return 'Import_customers_format.csv'
  if (segment === 'employees') return 'Import_employees_format.csv'
  return 'Import_items_format.csv'
}

function sendCsv(res: Response, filename: string, csv: string) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  res.send(csv)
}

function timestampSlug() {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
}

async function logOperation(
  req: OrgAuthedRequest,
  input: {
    action: 'import' | 'export'
    segment: DataSegment
    constraints?: Record<string, unknown> | null
    rowCount?: number | null
    fileName?: string | null
    status: 'completed' | 'failed' | 'pending'
    errorMessage?: string | null
  },
) {
  if (!req.appUser) throw new Error('Unauthorized')
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const employeeId = await resolveEmployeeId(supabase, orgId, req.appUser.id)
  const { data, error } = await supabase
    .from('data_import_export_operations')
    .insert(
      withOrgId(orgId, {
        action: input.action,
        segment: input.segment,
        performed_by_user_id: req.appUser.id,
        employee_id: employeeId,
        constraints: input.constraints ?? null,
        row_count: input.rowCount ?? null,
        file_name: input.fileName ?? null,
        status: input.status,
        error_message: input.errorMessage ?? null,
      }),
    )
    .select(
      'id, action, segment, row_count, file_name, status, error_message, created_at, employee_id, performed_by_user_id, constraints, employee:employees(id, full_name, employee_code), performer:users!performed_by_user_id(id, first_name, last_name, email)',
    )
    .single()

  if (error) throw new Error(error.message)
  return data
}

async function runImport(
  segment: DataSegment,
  supabase: ReturnType<typeof getSupabaseAdmin>,
  organizationId: string,
  rows: unknown[],
) {
  if (segment === 'suppliers') {
    return importSuppliersFromRows(supabase, organizationId, rows as Parameters<typeof importSuppliersFromRows>[2])
  }
  if (segment === 'customers') {
    return importCustomersFromRows(supabase, organizationId, rows as Parameters<typeof importCustomersFromRows>[2])
  }
  if (segment === 'employees') {
    return importEmployeesFromRows(supabase, organizationId, rows as Parameters<typeof importEmployeesFromRows>[2])
  }
  return importItemsFromRows(supabase, organizationId, rows as Parameters<typeof importItemsFromRows>[2])
}

function formatImportErrors(segment: DataSegment, errors: { row: number; field?: string; message: string }[]) {
  if (segment === 'suppliers') return formatSupplierImportErrors(errors)
  if (segment === 'customers') return formatCustomerImportErrors(errors)
  if (segment === 'employees') return formatEmployeeImportErrors(errors)
  return formatItemImportErrors(errors)
}

function formatImportSkips(
  segment: DataSegment,
  skipped: { row: number; name: string; message: string }[],
) {
  if (segment === 'suppliers') return formatSupplierImportSkips(skipped)
  if (segment === 'customers') return formatCustomerImportSkips(skipped)
  if (segment === 'employees') return formatEmployeeImportSkips(skipped)
  return formatItemImportSkips(skipped)
}

function entityLabel(segment: DataSegment): string {
  if (segment === 'suppliers') return 'supplier'
  if (segment === 'customers') return 'customer'
  if (segment === 'employees') return 'employee'
  return 'item'
}

dataImportExportRouter.get(
  '/operations',
  requireRole('admin', 'accountant', 'sales', 'store', 'production'),
  async (req: OrgAuthedRequest, res) => {
    const orgId = requireOrgId(req)
    const supabase = getSupabaseAdmin()
    const segment =
      typeof req.query.segment === 'string' && segmentSchema.safeParse(req.query.segment).success
        ? (req.query.segment as DataSegment)
        : null

    let q = supabase
      .from('data_import_export_operations')
      .select(
        'id, action, segment, row_count, file_name, status, error_message, created_at, employee_id, constraints, employee:employees(id, full_name, employee_code), performer:users!performed_by_user_id(id, first_name, last_name, email)',
      )
      .eq('organization_id', orgId)
      .order('created_at', { ascending: false })
      .limit(100)

    if (segment) q = q.eq('segment', segment)

    const { data, error } = await q
    if (error) {
      res.status(500).json({ error: error.message })
      return
    }
    res.json({ data: data ?? [] })
  },
)

dataImportExportRouter.get(
  '/sample',
  requireRole('admin', 'accountant', 'sales', 'store', 'production'),
  async (req: OrgAuthedRequest, res) => {
    const parsed = segmentSchema.safeParse(req.query.segment)
    if (!parsed.success) {
      res.status(400).json({ error: 'segment must be suppliers, customers, employees, or items' })
      return
    }
    sendCsv(res, sampleFileName(parsed.data), buildSampleCsv(parsed.data))
  },
)

dataImportExportRouter.post(
  '/export',
  requireRole('admin', 'accountant', 'sales', 'store', 'production'),
  async (req: OrgAuthedRequest, res) => {
    const parsed = exportBodySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const { segment, constraints } = parsed.data
    const fileName = `${segment}-export-${timestampSlug()}.csv`

    try {
      const supabase = getSupabaseAdmin()
      const orgId = requireOrgId(req)
      const { csv, rowCount } = await buildExportCsv(supabase, orgId, segment, constraints ?? {})
      await logOperation(req, {
        action: 'export',
        segment,
        constraints: constraints ?? null,
        rowCount,
        fileName,
        status: 'completed',
      })
      sendCsv(res, fileName, csv)
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Export failed'
      try {
        await logOperation(req, {
          action: 'export',
          segment,
          constraints: constraints ?? null,
          fileName,
          status: 'failed',
          errorMessage: message,
        })
      } catch {
        // ignore secondary log failure
      }
      res.status(500).json({ error: message })
    }
  },
)

dataImportExportRouter.post(
  '/import',
  requireRole('admin', 'store'),
  upload.single('file'),
  async (req: OrgAuthedRequest, res) => {
    const segmentParsed = segmentSchema.safeParse(req.body.segment)
    if (!segmentParsed.success) {
      res.status(400).json({ error: 'segment must be suppliers, customers, employees, or items' })
      return
    }
    const segment = segmentParsed.data

    if (!req.file) {
      res.status(400).json({ error: 'CSV or XLSX file is required' })
      return
    }

    const name = req.file.originalname.toLowerCase()
    const allowed =
      req.file.mimetype === 'text/csv' ||
      req.file.mimetype === 'application/vnd.ms-excel' ||
      req.file.mimetype ===
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      name.endsWith('.csv') ||
      name.endsWith('.xlsx') ||
      name.endsWith('.xls')

    if (!allowed) {
      res.status(400).json({ error: 'Only CSV or Excel (.xlsx, .xls) files are allowed' })
      return
    }

    let constraints: Record<string, unknown> | null = null
    if (typeof req.body.constraints === 'string' && req.body.constraints.trim()) {
      try {
        constraints = JSON.parse(req.body.constraints) as Record<string, unknown>
      } catch {
        res.status(400).json({ error: 'Invalid constraints JSON' })
        return
      }
    }

    let rows: unknown[]
    try {
      if (segment === 'suppliers') {
        rows = parseSupplierImportBuffer(req.file.buffer, req.file.originalname)
      } else if (segment === 'customers') {
        rows = parseCustomerImportBuffer(req.file.buffer, req.file.originalname)
      } else if (segment === 'employees') {
        rows = parseEmployeeImportBuffer(req.file.buffer, req.file.originalname)
      } else {
        rows = parseItemImportBuffer(req.file.buffer, req.file.originalname)
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to read file'
      await logOperation(req, {
        action: 'import',
        segment,
        constraints,
        fileName: req.file.originalname,
        status: 'failed',
        errorMessage: message,
      })
      res.status(400).json({ error: message })
      return
    }

    if (rows.length === 0) {
      const message = `No ${segment} rows found in the file`
      await logOperation(req, {
        action: 'import',
        segment,
        constraints,
        fileName: req.file.originalname,
        status: 'failed',
        errorMessage: message,
      })
      res.status(400).json({ error: message })
      return
    }

    try {
      const supabase = getSupabaseAdmin()
      const orgId = requireOrgId(req)
      const result = await runImport(segment, supabase, orgId, rows)

      if (result.errors && result.errors.length > 0) {
        const detail = formatImportErrors(segment, result.errors)
        await logOperation(req, {
          action: 'import',
          segment,
          constraints,
          fileName: req.file.originalname,
          rowCount: 0,
          status: 'failed',
          errorMessage: detail,
        })
        res.status(400).json({
          error: 'Import failed validation. No records were imported.',
          details: result.errors,
          message: detail,
        })
        return
      }

      const skipDetail = result.skipped.length > 0 ? formatImportSkips(segment, result.skipped) : null
      const summaryParts = [`Imported ${result.imported} ${entityLabel(segment)}(s).`]
      if (result.skipped.length > 0) {
        summaryParts.push(`Skipped ${result.skipped.length} row(s) due to conflicts.`)
      }

      const operation = await logOperation(req, {
        action: 'import',
        segment,
        constraints,
        fileName: req.file.originalname,
        rowCount: result.imported,
        status: 'completed',
        errorMessage: skipDetail,
      })

      res.json({
        data: operation,
        imported: result.imported,
        skipped: result.skipped,
        message: summaryParts.join(' '),
        ...(skipDetail ? { warning: skipDetail } : {}),
      })
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Import failed'
      try {
        await logOperation(req, {
          action: 'import',
          segment,
          constraints,
          fileName: req.file.originalname,
          status: 'failed',
          errorMessage: message,
        })
      } catch {
        // ignore secondary log failure
      }
      res.status(500).json({ error: message })
    }
  },
)
