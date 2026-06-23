import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabaseAdmin } from './supabase.js'

export type CompanyProfileData = {
  name: string
  address: string
  gstin: string
  pan: string
  cin: string
  tel?: string | null
  email?: string | null
}

export type BankProfileData = {
  account_name: string
  bank_branch: string
  account_number: string
  ifsc_code: string
}

export type ProformaCompanyBlock = {
  legalName: string
  addressLines: string[]
  panCinLine: string
  telEmailLine: string
  bankLines: string[]
}

const MISSING_PROFILE_HINT =
  'Set default company and bank profiles in Finance → Settings (invoice settings).'

function splitAddressLines(address: string): string[] {
  const normalized = address.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []
  if (normalized.includes('\n')) {
    return normalized
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (normalized.includes('|')) {
    return normalized
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return [normalized]
}

function formatTelEmail(tel?: string | null, email?: string | null): string {
  const parts: string[] = []
  const t = tel?.trim()
  const e = email?.trim()
  if (t) parts.push(`Tel.: ${t}`)
  if (e) parts.push(`Email: ${e}`)
  return parts.join(', ') || ''
}

export function mapProfilesToProformaCompany(
  company: CompanyProfileData,
  bank: BankProfileData | null,
): ProformaCompanyBlock {
  const pan = company.pan.trim()
  const cin = company.cin.trim()
  const bankLines: string[] = []
  if (bank) {
    const branch = bank.bank_branch.trim()
    if (branch) bankLines.push(branch)
    const ac = bank.account_number.trim()
    const ifsc = bank.ifsc_code.trim()
    if (ac || ifsc) {
      bankLines.push(`A/C No-${ac}, IFSC Code No - ${ifsc}`)
    }
  }

  return {
    legalName: company.name.trim(),
    addressLines: splitAddressLines(company.address),
    panCinLine: `PAN: ${pan}, CIN: ${cin}`,
    telEmailLine: formatTelEmail(company.tel, company.email),
    bankLines,
  }
}

function parseCompanyProfile(raw: Record<string, unknown> | null): CompanyProfileData | null {
  if (!raw) return null
  const name = String(raw.name ?? '').trim()
  const address = String(raw.address ?? '').trim()
  const gstin = String(raw.gstin ?? '').trim()
  const pan = String(raw.pan ?? '').trim()
  const cin = String(raw.cin ?? '').trim()
  if (!name || !address || !gstin || !pan || !cin) return null
  return {
    name,
    address,
    gstin,
    pan,
    cin,
    tel: raw.tel != null ? String(raw.tel).trim() || null : null,
    email: raw.email != null ? String(raw.email).trim() || null : null,
  }
}

function parseBankProfile(raw: Record<string, unknown> | null): BankProfileData | null {
  if (!raw) return null
  const account_name = String(raw.account_name ?? '').trim()
  const bank_branch = String(raw.bank_branch ?? '').trim()
  const account_number = String(raw.account_number ?? '').trim()
  const ifsc_code = String(raw.ifsc_code ?? '').trim()
  if (!account_name || !bank_branch || !account_number || !ifsc_code) return null
  return { account_name, bank_branch, account_number, ifsc_code }
}

export async function loadDefaultCompanyProfile(
  supabase: SupabaseClient = getSupabaseAdmin(),
): Promise<CompanyProfileData | null> {
  const { data, error } = await supabase
    .from('invoice_settings_profiles')
    .select('data')
    .eq('setting_type', 'company')
    .eq('is_default', true)
    .maybeSingle()

  if (error) throw new Error(error.message)
  return parseCompanyProfile((data?.data as Record<string, unknown> | null) ?? null)
}

export async function loadDefaultBankProfile(
  supabase: SupabaseClient = getSupabaseAdmin(),
): Promise<BankProfileData | null> {
  const { data, error } = await supabase
    .from('invoice_settings_profiles')
    .select('data')
    .eq('setting_type', 'bank')
    .eq('is_default', true)
    .maybeSingle()

  if (error) throw new Error(error.message)
  return parseBankProfile((data?.data as Record<string, unknown> | null) ?? null)
}

const PLACEHOLDER_COMPANY: ProformaCompanyBlock = {
  legalName: 'YOUR COMPANY NAME',
  addressLines: ['COMPANY ADDRESS'],
  panCinLine: 'PAN: ________, CIN: ________',
  telEmailLine: 'Tel.: ________, Email: ________',
  bankLines: [],
}

/** Sync env-only fallback for document HTML builders that already have per-document company overrides. */
export function getProformaCompanyEnvFallback(): ProformaCompanyBlock {
  return proformaCompanyFromEnv() ?? PLACEHOLDER_COMPANY
}

function proformaCompanyFromEnv(): ProformaCompanyBlock | null {
  const name = process.env.PI_COMPANY_NAME?.trim()
  const addr = process.env.PI_COMPANY_ADDRESS?.trim()
  const panCin = process.env.PI_PAN_CIN?.trim()
  const tel = process.env.PI_TEL_EMAIL?.trim()
  const bank = process.env.PI_BANK?.trim()
  if (!name || !addr || !panCin || !tel) return null

  return {
    legalName: name,
    addressLines: splitAddressLines(addr),
    panCinLine: panCin,
    telEmailLine: tel,
    bankLines: bank ? splitAddressLines(bank.replace(/\|/g, '\n')) : [],
  }
}

/** Default seller block for proforma invoices — DB profiles first, then PI_* env fallback. */
export async function resolveProformaCompany(
  supabase: SupabaseClient = getSupabaseAdmin(),
): Promise<ProformaCompanyBlock> {
  const company = await loadDefaultCompanyProfile(supabase)
  if (company) {
    const bank = await loadDefaultBankProfile(supabase)
    return mapProfilesToProformaCompany(company, bank)
  }

  const fromEnv = proformaCompanyFromEnv()
  if (fromEnv) return fromEnv

  throw new Error(MISSING_PROFILE_HINT)
}

/** Map partial company row (e.g. from dispatch invoice snapshot) onto proforma block with DB/env fallbacks. */
export async function resolveProformaCompanyWithOverrides(
  overrides: Partial<{
    name: string | null
    address: string | null
    pan: string | null
    cin: string | null
    tel: string | null
    email: string | null
  }>,
  supabase: SupabaseClient = getSupabaseAdmin(),
): Promise<ProformaCompanyBlock> {
  const base = await resolveProformaCompany(supabase)
  const name = overrides.name?.trim() || base.legalName
  const address = overrides.address?.trim()
  const pan = overrides.pan?.trim()
  const cin = overrides.cin?.trim()
  const tel = overrides.tel?.trim()
  const email = overrides.email?.trim()

  return {
    legalName: name,
    addressLines: address ? splitAddressLines(address) : base.addressLines,
    panCinLine:
      pan || cin ? `PAN: ${pan ?? ''}, CIN: ${cin ?? ''}`.replace(/,\s*$/, '') : base.panCinLine,
    telEmailLine:
      tel || email
        ? formatTelEmail(tel ?? null, email ?? null) || base.telEmailLine
        : base.telEmailLine,
    bankLines: base.bankLines,
  }
}
