import type { SupabaseClient } from '@supabase/supabase-js'
import { withOrgId } from './org-scope.js'

export const DEFAULT_ITEM_TYPES = [
  { code: 'finished_good', name: 'Finished good', is_system: true },
  { code: 'semi_finished', name: 'Semi-finished', is_system: true },
  { code: 'raw_material', name: 'Raw material', is_system: true },
  { code: 'packaging', name: 'Packaging', is_system: true },
  { code: 'service', name: 'Service', is_system: true },
] as const

export const DEFAULT_UNITS_OF_MEASURE = [
  { code: 'pcs', name: 'pcs', is_system: true },
  { code: 'kg', name: 'kg', is_system: true },
  { code: 'g', name: 'g', is_system: true },
  { code: 'ton', name: 'ton', is_system: true },
  { code: 'm', name: 'm', is_system: true },
  { code: 'cm', name: 'cm', is_system: true },
  { code: 'l', name: 'l', is_system: true },
  { code: 'ml', name: 'ml', is_system: true },
  { code: 'sqm', name: 'sqm', is_system: true },
  { code: 'box', name: 'box', is_system: true },
  { code: 'dozen', name: 'dozen', is_system: true },
  { code: 'pair', name: 'pair', is_system: true },
  { code: 'set', name: 'set', is_system: true },
  { code: 'bundle', name: 'bundle', is_system: true },
  { code: 'roll', name: 'roll', is_system: true },
  { code: 'sheet', name: 'sheet', is_system: true },
] as const

export type ItemTypeMaster = {
  id: string
  code: string
  name: string
  is_system: boolean
  created_at: string
}

export type UnitOfMeasureMaster = {
  id: string
  code: string
  name: string
  is_system: boolean
  created_at: string
}

export type ItemCategoryMaster = {
  id: string
  name: string
  created_at: string
}

export function slugifyMasterCode(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return slug || 'item'
}

const ITEM_TYPE_ALIASES: Record<string, string> = {
  finished_good: 'finished_good',
  finishedgood: 'finished_good',
  fg: 'finished_good',
  'finished good': 'finished_good',
  semi_finished: 'semi_finished',
  semifinished: 'semi_finished',
  sf: 'semi_finished',
  'semi-finished': 'semi_finished',
  'semi finished': 'semi_finished',
  raw_material: 'raw_material',
  rawmaterial: 'raw_material',
  rm: 'raw_material',
  'raw material': 'raw_material',
  packaging: 'packaging',
  packing: 'packaging',
  service: 'service',
}

export function resolveItemTypeCode(value: string, masters: ItemTypeMaster[]): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const normalized = trimmed.toLowerCase().replace(/\s+/g, '_')
  const alias = ITEM_TYPE_ALIASES[normalized] ?? ITEM_TYPE_ALIASES[trimmed.toLowerCase()]
  if (alias && masters.some((m) => m.code === alias)) return alias
  const byCode = masters.find((m) => m.code === normalized)
  if (byCode) return byCode.code
  const lower = trimmed.toLowerCase()
  const byName = masters.find((m) => m.name.toLowerCase() === lower)
  if (byName) return byName.code
  return null
}

export async function ensureDefaultItemTypes(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<void> {
  const { count, error: countErr } = await supabase
    .from('item_type_masters')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
  if (countErr) throw new Error(countErr.message)
  if ((count ?? 0) > 0) return

  const { error } = await supabase
    .from('item_type_masters')
    .insert(DEFAULT_ITEM_TYPES.map((row) => withOrgId(organizationId, row)))
  if (error) throw new Error(error.message)
}

export async function ensureDefaultUnitsOfMeasure(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<void> {
  const { count, error: countErr } = await supabase
    .from('unit_of_measure_masters')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
  if (countErr) throw new Error(countErr.message)
  if ((count ?? 0) > 0) return

  const { error } = await supabase
    .from('unit_of_measure_masters')
    .insert(DEFAULT_UNITS_OF_MEASURE.map((row) => withOrgId(organizationId, row)))
  if (error) throw new Error(error.message)
}

export async function listItemTypes(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<ItemTypeMaster[]> {
  await ensureDefaultItemTypes(supabase, organizationId)
  const { data, error } = await supabase
    .from('item_type_masters')
    .select('id, code, name, is_system, created_at')
    .eq('organization_id', organizationId)
    .order('is_system', { ascending: false })
    .order('name')
  if (error) throw new Error(error.message)
  return (data ?? []) as ItemTypeMaster[]
}

export async function listUnitsOfMeasure(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<UnitOfMeasureMaster[]> {
  await ensureDefaultUnitsOfMeasure(supabase, organizationId)
  const { data, error } = await supabase
    .from('unit_of_measure_masters')
    .select('id, code, name, is_system, created_at')
    .eq('organization_id', organizationId)
    .order('is_system', { ascending: false })
    .order('name')
  if (error) throw new Error(error.message)
  return (data ?? []) as UnitOfMeasureMaster[]
}

export async function listItemCategories(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<ItemCategoryMaster[]> {
  const { data, error } = await supabase
    .from('item_category_masters')
    .select('id, name, created_at')
    .eq('organization_id', organizationId)
    .order('name')
  if (error) throw new Error(error.message)
  return (data ?? []) as ItemCategoryMaster[]
}

async function uniqueItemTypeCode(
  supabase: SupabaseClient,
  organizationId: string,
  base: string,
): Promise<string> {
  let candidate = base
  for (let i = 0; i < 20; i++) {
    const { data } = await supabase
      .from('item_type_masters')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('code', candidate)
      .maybeSingle()
    if (!data) return candidate
    candidate = `${base}_${i + 2}`.slice(0, 48)
  }
  return `${base}_${Date.now().toString(36)}`.slice(0, 48)
}

async function uniqueUomCode(
  supabase: SupabaseClient,
  organizationId: string,
  base: string,
): Promise<string> {
  let candidate = base
  for (let i = 0; i < 20; i++) {
    const { data } = await supabase
      .from('unit_of_measure_masters')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('code', candidate)
      .maybeSingle()
    if (!data) return candidate
    candidate = `${base}_${i + 2}`.slice(0, 48)
  }
  return `${base}_${Date.now().toString(36)}`.slice(0, 48)
}

export async function addItemType(
  supabase: SupabaseClient,
  organizationId: string,
  name: string,
): Promise<ItemTypeMaster> {
  await ensureDefaultItemTypes(supabase, organizationId)
  const trimmed = name.trim()
  const baseCode = slugifyMasterCode(trimmed)
  const code = await uniqueItemTypeCode(supabase, organizationId, baseCode)
  const { data, error } = await supabase
    .from('item_type_masters')
    .insert(withOrgId(organizationId, { code, name: trimmed, is_system: false }))
    .select('id, code, name, is_system, created_at')
    .single()
  if (error) {
    if (/unique|duplicate/i.test(error.message)) {
      throw new Error('An item type with this name already exists')
    }
    throw new Error(error.message)
  }
  return data as ItemTypeMaster
}

export async function addUnitOfMeasure(
  supabase: SupabaseClient,
  organizationId: string,
  name: string,
): Promise<UnitOfMeasureMaster> {
  await ensureDefaultUnitsOfMeasure(supabase, organizationId)
  const trimmed = name.trim()
  const baseCode = slugifyMasterCode(trimmed)
  const code = await uniqueUomCode(supabase, organizationId, baseCode)
  const { data, error } = await supabase
    .from('unit_of_measure_masters')
    .insert(withOrgId(organizationId, { code, name: trimmed, is_system: false }))
    .select('id, code, name, is_system, created_at')
    .single()
  if (error) {
    if (/unique|duplicate/i.test(error.message)) {
      throw new Error('A unit of measure with this name already exists')
    }
    throw new Error(error.message)
  }
  return data as UnitOfMeasureMaster
}

export async function addItemCategory(
  supabase: SupabaseClient,
  organizationId: string,
  name: string,
): Promise<ItemCategoryMaster> {
  const trimmed = name.trim()
  const { data, error } = await supabase
    .from('item_category_masters')
    .insert(withOrgId(organizationId, { name: trimmed }))
    .select('id, name, created_at')
    .single()
  if (error) {
    if (/unique|duplicate/i.test(error.message)) {
      throw new Error('A category with this name already exists')
    }
    throw new Error(error.message)
  }
  return data as ItemCategoryMaster
}

export async function seedItemMastersForOrganization(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<void> {
  await ensureDefaultItemTypes(supabase, organizationId)
  await ensureDefaultUnitsOfMeasure(supabase, organizationId)
}
