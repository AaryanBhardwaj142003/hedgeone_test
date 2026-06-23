import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const bomRouter = Router()

/** Supabase nested FK selects are typed as T | T[]; normalize to a single row. */
function asSingle<T>(value: T | T[] | null | undefined): T | null {
  if (value == null) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

const lineSchema = z.object({
  component_item_id: z.string().uuid(),
  quantity_per: z.coerce.number().positive(),
  component_name: z.string().trim().min(1).optional(),
  uom: z.string().trim().min(1).optional(),
  unit_cost: z.coerce.number().nonnegative().optional(),
  line_no: z.number().int().positive().optional(),
})

const createSchema = z.object({
  parent_item_id: z.string().uuid(),
  output_quantity: z.coerce.number().positive().default(1),
  output_uom: z.string().trim().min(1).default('pcs'),
  is_active: z.boolean().default(true),
  is_default: z.boolean().default(false),
  description: z.string().trim().max(1000).optional(),
  version: z.number().int().positive().optional(),
  lines: z.array(lineSchema).min(1),
})

bomRouter.get('/search-items', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  const scope = typeof req.query.scope === 'string' ? req.query.scope : 'component'

  let q = supabase
    .from('items')
    .select('id, sku, name, item_type, uom, cost_per_unit, standard_cost').eq('organization_id', orgId)
    .eq('is_active', true)
    .order('sku')

  if (scope === 'parent') {
    q = q.in('item_type', ['finished_good', 'semi_finished'])
  }

  if (search) {
    const safe = search.replace(/,/g, ' ')
    const esc = safe.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
    const pattern = `%${esc}%`
    q = q.or(`sku.ilike.${pattern},name.ilike.${pattern}`)
  }

  const { data, error } = await q.limit(80)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data: data ?? [] })
})

bomRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : ''

  const { data, error } = await supabase
    .from('bom_headers')
    .select(
      `
      id,
      bom_code,
      is_active,
      is_default,
      output_quantity,
      output_uom,
      created_at,
      parent_item:items(id, sku, name),
      bom_lines(
        id,
        component_item_id,
        component_name,
        quantity_per,
        unit_cost,
        component_item:items(id, sku, name)
      )
      `,
    ).eq('organization_id', orgId)
    .order('created_at', { ascending: false })

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  const rows = (data ?? []).map((row) => {
    const lines = row.bom_lines ?? []
    const total_cost = lines.reduce(
      (sum, line) => sum + Number(line.quantity_per || 0) * Number(line.unit_cost || 0),
      0,
    )
    return {
      id: row.id,
      bom_code: row.bom_code,
      is_active: row.is_active,
      is_default: row.is_default,
      item: asSingle(row.parent_item),
      total_cost,
      raw_materials: lines.map((line) => {
        const component = asSingle(line.component_item)
        return {
          id: line.component_item_id,
          sku: component?.sku ?? '',
          name: line.component_name ?? component?.name ?? '',
        }
      }),
    }
  })

  const filtered = search
    ? rows.filter((row) => {
        const parentSku = String(row.item?.sku ?? '').toLowerCase()
        const parentName = String(row.item?.name ?? '').toLowerCase()
        const code = String(row.bom_code ?? '').toLowerCase()
        const raw = row.raw_materials
          .map((r) => `${r.sku} ${r.name}`.toLowerCase())
          .join(' ')
        return (
          parentSku.includes(search) ||
          parentName.includes(search) ||
          code.includes(search) ||
          raw.includes(search)
        )
      })
    : rows

  res.json({ data: filtered })
})

bomRouter.get('/id/:bomId', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('bom_headers')
    .select(
      `
      *,
      parent_item:items(id, sku, name, item_type)
      `,
    ).eq('organization_id', orgId)
    .eq('id', req.params.bomId)
    .maybeSingle()

  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }
  if (!header) {
    res.status(404).json({ error: 'BOM not found' })
    return
  }

  const { data: lines, error: lErr } = await supabase
    .from('bom_lines')
    .select(
      `
      *,
      component_item:items(id, sku, name, item_type)
      `,
    ).eq('organization_id', orgId)
    .eq('bom_id', header.id)
    .order('line_no', { ascending: true })

  if (lErr) {
    res.status(500).json({ error: lErr.message })
    return
  }

  const total_cost = (lines ?? []).reduce(
    (sum, line) => sum + Number(line.quantity_per || 0) * Number(line.unit_cost || 0),
    0,
  )

  res.json({
    data: {
      ...header,
      bom_lines: lines ?? [],
      total_cost,
    },
  })
})

bomRouter.get('/:parentItemId', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('bom_headers')
    .select('*').eq('organization_id', orgId)
    .eq('parent_item_id', req.params.parentItemId)
    .eq('is_active', true)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }
  if (!header) {
    res.status(404).json({ error: 'No active BOM for this item' })
    return
  }

  const { data: lines, error: lErr } = await supabase
    .from('bom_lines')
    .select('*, items(*)').eq('organization_id', orgId)
    .eq('bom_id', header.id)
    .order('line_no', { ascending: true })

  if (lErr) {
    res.status(500).json({ error: lErr.message })
    return
  }

  res.json({ data: { ...header, bom_lines: lines } })
})

bomRouter.post('/', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = createSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const version = parsed.data.version ?? 1

  const { data: header, error: hErr } = await supabase
    .from('bom_headers')
    .insert(
      withOrgId(orgId, {
        parent_item_id: parsed.data.parent_item_id,
        version,
        is_active: parsed.data.is_active,
        is_default: parsed.data.is_default,
        output_quantity: parsed.data.output_quantity,
        output_uom: parsed.data.output_uom,
        description: parsed.data.description ?? null,
      }),
    )
    .select()
    .single()

  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }

  const componentIds = [...new Set(parsed.data.lines.map((l) => l.component_item_id))]
  const { data: componentItems, error: compErr } = await supabase
    .from('items')
    .select('id, name, uom, cost_per_unit, standard_cost').eq('organization_id', orgId)
    .in('id', componentIds)
  if (compErr) {
    res.status(500).json({ error: compErr.message })
    return
  }
  const compMap = new Map((componentItems ?? []).map((i) => [i.id, i]))

  const lines = parsed.data.lines.map((l, i) => {
    const item = compMap.get(l.component_item_id)
    return {
      bom_id: header.id,
      line_no: l.line_no ?? i + 1,
      component_item_id: l.component_item_id,
      component_name: l.component_name ?? item?.name ?? null,
      uom: l.uom ?? item?.uom ?? null,
      unit_cost: l.unit_cost ?? Number(item?.cost_per_unit ?? item?.standard_cost ?? 0),
      quantity_per: l.quantity_per,
    }
  })

  const { error: lErr } = await supabase.from('bom_lines').insert(lines.map((l) => withOrgId(orgId, l)))
  if (lErr) {
    res.status(500).json({ error: lErr.message })
    return
  }

  if (parsed.data.is_default) {
    await supabase
      .from('bom_headers').update({ is_default: false }).eq('organization_id', orgId).eq('parent_item_id', parsed.data.parent_item_id)
      .neq('id', header.id)
      .eq('is_active', true)
  }

  const { data: linesOut } = await supabase
    .from('bom_lines')
    .select('*, items(*)').eq('organization_id', orgId)
    .eq('bom_id', header.id)

  res.status(201).json({ data: { ...header, bom_lines: linesOut } })
})
