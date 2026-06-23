import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'
import {
  assertEmployeeWorkEmailAvailable,
  createEmployeeInvitation,
  loadErpAccessForEmployee,
  revokeEmployeeLogin,
} from '../services/employee-invitation.js'

export const employeesRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })
const allowedDepartments = [
  'Sales',
  'Production',
  'Quality',
  'Store',
  'Dispatch',
  'Accounts',
  'Impex',
  'General Staff',
  'Human Resources',
  'Management',
] as const
const deboardTypes = ['Company initiated Removal', 'Employee initiated Resignation'] as const
type JsonObj = Record<string, unknown>

const contactBankSchema = z.object({
  address: z.string().min(1, 'Address is required'),
  email: z.string().email().optional().or(z.literal('')),
  phone_numbers: z
    .string()
    .transform((s) =>
      s
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.string()).min(1, 'At least one phone number is required')),
  account_holder_name: z.string().min(1, 'Account holder name is required'),
  bank_name: z.string().min(1, 'Bank name is required'),
  bank_branch: z.string().min(1, 'Bank branch is required'),
  ifsc_code: z.string().min(1, 'IFSC code is required'),
  account_number: z.string().min(1, 'Account number is required'),
  is_account_holder_different: z.coerce.boolean().optional().default(false),
})

employeesRouter.get('/', requireRole('admin', 'accountant', 'production'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase.from('employees').select('*').eq('organization_id', orgId).order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

employeesRouter.get('/edit-logs/list', requireRole('admin', 'accountant', 'production'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('employee_edit_logs')
    .select('*, employee:employees(employee_code, full_name), actor:users(first_name, last_name, email, role)').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

const withSignedDocumentUrls = async (employee: JsonObj & { [k: string]: unknown }) => {
  const supabase = getSupabaseAdmin()
  const toSignedUrl = async (path: string | null | undefined) => {
    if (!path) return null
    const { data: signed, error: signErr } = await supabase.storage
      .from('employee-documents')
      .createSignedUrl(path, 60 * 15)
    if (signErr) return null
    return signed.signedUrl
  }

  const [aadharCardUrl, panCardUrl, bankDocumentUrl] = await Promise.all([
    toSignedUrl((employee.aadhar_card_path as string | null | undefined) ?? null),
    toSignedUrl((employee.pan_card_path as string | null | undefined) ?? null),
    toSignedUrl((employee.bank_proof_path as string | null | undefined) ?? null),
  ])
  return {
    aadhar_card: aadharCardUrl,
    pan_card: panCardUrl,
    bank_document: bankDocumentUrl,
  }
}

const fetchEmployeeBundle = async (orgId: string, employeeId: string) => {
  const supabase = getSupabaseAdmin()
  const { data: employee } = await supabase.from('employees').select('*').eq('organization_id', orgId).eq('id', employeeId).maybeSingle()
  if (!employee) return null
  const { data: contact } = await supabase.from('employee_contacts').select('*').eq('organization_id', orgId).eq('employee_id', employeeId).maybeSingle()
  const { data: bankDetails } = await supabase
    .from('employee_bank_details')
    .select('*').eq('organization_id', orgId)
    .eq('employee_id', employeeId)
    .maybeSingle()
  const { data: statusRequests } = await supabase
    .from('employee_status_requests')
    .select('*, initiator:users(first_name,last_name,email), reviewer:users!reviewed_by_user_id(first_name,last_name,email)').eq('organization_id', orgId)
    .eq('employee_id', employeeId)
    .order('created_at', { ascending: false })
  const documentUrls = await withSignedDocumentUrls(employee)
  const accountHolderAadhar = bankDetails?.account_holder_aadhar_path
    ? await supabase.storage.from('employee-documents').createSignedUrl(bankDetails.account_holder_aadhar_path, 60 * 15)
    : null
  const erpAccess = await loadErpAccessForEmployee(
    orgId,
    employeeId,
    (employee.user_id as string | null) ?? null,
  )

  return {
    ...employee,
    document_urls: {
      ...documentUrls,
      account_holder_aadhar: accountHolderAadhar?.data?.signedUrl ?? null,
    },
    contact: contact ?? null,
    bank_details: bankDetails ?? null,
    status_requests: statusRequests ?? [],
    erp_access: erpAccess,
  }
}

employeesRouter.get(
  '/by-code/:employeeCode',
  requireRole('admin', 'accountant', 'production'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const supabase = getSupabaseAdmin()
    const { data, error } = await supabase
      .from('employees')
      .select('id').eq('organization_id', orgId)
      .eq('employee_code', req.params.employeeCode)
      .maybeSingle()
    if (error) {
      res.status(500).json({ error: error.message })
      return
    }
    if (!data) {
      res.status(404).json({ error: 'Employee not found' })
      return
    }

    const bundle = await fetchEmployeeBundle(orgId, data.id)
    res.json({ data: bundle })
  },
)

employeesRouter.post('/:id/invite', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  try {
    const result = await createEmployeeInvitation({
      organizationId: orgId,
      employeeId: req.params.id,
      invitedByUserId: req.appUser.id,
    })
    res.status(201).json(result)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to create invitation'
    const status = message.includes('already') || message.includes('email') ? 400 : 500
    res.status(status).json({ error: message })
  }
})

employeesRouter.post('/:id/revoke-login', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)

  try {
    await revokeEmployeeLogin({
      organizationId: orgId,
      employeeId: req.params.id,
    })
    res.json({ ok: true })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to revoke login'
    const status = message.includes('does not have') ? 400 : 500
    res.status(status).json({ error: message })
  }
})

employeesRouter.post('/:id/invite', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  try {
    const result = await createEmployeeInvitation({
      organizationId: orgId,
      employeeId: req.params.id,
      invitedByUserId: req.appUser.id,
    })
    res.status(201).json(result)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to create invitation'
    const status = message.includes('already') || message.includes('email') ? 400 : 500
    res.status(status).json({ error: message })
  }
})

employeesRouter.post('/:id/revoke-login', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)

  try {
    await revokeEmployeeLogin({
      organizationId: orgId,
      employeeId: req.params.id,
    })
    res.json({ ok: true })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to revoke login'
    const status = message.includes('does not have') ? 400 : 500
    res.status(status).json({ error: message })
  }
})

employeesRouter.get('/:id', requireRole('admin', 'accountant', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const bundle = await fetchEmployeeBundle(orgId, req.params.id)
  if (!bundle) {
    res.status(404).json({ error: 'Employee not found' })
    return
  }
  res.json({ data: bundle })
})

const employeeSchema = z.object({
  full_name: z.string().min(1, 'Name is required'),
  date_of_birth: z.string().min(1, 'Date of birth is required'),
  position: z.string().min(1, 'Position is required'),
  department: z.enum(allowedDepartments, { message: 'Select a valid department' }),
  date_of_hire: z.string().optional(),
  salary_ctc: z.coerce.number().positive('CTC must be positive'),
  salary_in_hand: z.coerce.number().positive('In-hand salary must be positive'),
})
const createEmployeeSchema = employeeSchema.merge(contactBankSchema)

/** Editable employee fields only — name, employee code, and DOB are immutable after creation. */
const patchEmployeeRecordSchema = z
  .object({
    department: z.enum(allowedDepartments, { message: 'Select a valid department' }).optional(),
    position: z.string().min(1, 'Position is required').optional(),
    date_of_hire: z.string().optional(),
    salary_ctc: z.coerce.number().positive('CTC must be positive').optional(),
    salary_in_hand: z.coerce.number().positive('In-hand salary must be positive').optional(),
  })
  .refine(
    (data) =>
      data.salary_ctc == null ||
      data.salary_in_hand == null ||
      Number(data.salary_in_hand) < Number(data.salary_ctc),
    { message: 'In-hand salary must be less than CTC', path: ['salary_in_hand'] },
  )
const deboardRequestSchema = z.object({
  reason_type: z.enum(deboardTypes),
  reason_description: z.string().min(1, 'Reason is required'),
  effective_date: z.string().optional(),
})
const rehireRequestSchema = contactBankSchema
  .pick({
    account_holder_name: true,
    bank_name: true,
    bank_branch: true,
    ifsc_code: true,
    account_number: true,
    is_account_holder_different: true,
  })
  .merge(
    z.object({
      date_of_rehire: z.string().optional(),
      salary_ctc: z.coerce.number().positive('CTC must be positive'),
      salary_in_hand: z.coerce.number().positive('In-hand salary must be positive'),
      department: z.enum(allowedDepartments, { message: 'Select a valid department' }),
      position: z.string().min(1, 'Position is required'),
    }),
  )
  .refine((d) => d.salary_in_hand < d.salary_ctc, {
    message: 'In-hand salary must be less than CTC',
    path: ['salary_in_hand'],
  })

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function uploadEmployeeFile(
  employeeId: string,
  label: 'aadhar' | 'pan' | 'bank_proof',
  file: Express.Multer.File,
): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `${employeeId}/${label}-${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('employee-documents').upload(path, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  })
  if (error) throw new Error(error.message)
  return path
}

const EMPLOYEE_CONTACT_CONFLICT = 'employee_id'
const EMPLOYEE_BANK_CONFLICT = 'employee_id'

function mapEmployeeContactDbError(message: string, code?: string): string {
  if (code === '23505' && message.includes('uq_employee_contacts_org_email')) {
    return 'This email is already used by another employee in your organization'
  }
  return message
}

async function logEmployeeEdit(employeeId: string, actorUserId: string, action: string, details: JsonObj) {
  const supabase = getSupabaseAdmin()
  await supabase.from('employee_edit_logs').insert({
    employee_id: employeeId,
    actor_user_id: actorUserId,
    action,
    details,
  })
}

employeesRouter.post(
  '/',
  requireRole('admin'),
  upload.fields([
    { name: 'aadhar_card', maxCount: 1 },
    { name: 'pan_card', maxCount: 1 },
    { name: 'bank_proof', maxCount: 1 },
    { name: 'account_holder_aadhar_card', maxCount: 1 },
  ]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const parsed = createEmployeeSchema
      .refine((data) => data.salary_in_hand < data.salary_ctc, {
        message: 'In-hand salary must be less than CTC',
        path: ['salary_in_hand'],
      })
      .safeParse(req.body)

    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
    const aadharCard = files.aadhar_card?.[0]
    const panCard = files.pan_card?.[0]
    const bankProof = files.bank_proof?.[0]
    const accountHolderAadharCard = files.account_holder_aadhar_card?.[0]

    if (!aadharCard || !bankProof) {
      res.status(400).json({ error: 'Aadhar card and bank proof files are required' })
      return
    }

    const employeeId = crypto.randomUUID()
    try {
      const [aadharPath, panPath, bankPath] = await Promise.all([
        uploadEmployeeFile(employeeId, 'aadhar', aadharCard),
        panCard ? uploadEmployeeFile(employeeId, 'pan', panCard) : Promise.resolve(null),
        uploadEmployeeFile(employeeId, 'bank_proof', bankProof),
      ])

      const supabase = getSupabaseAdmin()
      const { data, error } = await supabase
        .from('employees')
        .insert(
          withOrgId(orgId, {
          id: employeeId,
          full_name: parsed.data.full_name.trim(),
          date_of_birth: parsed.data.date_of_birth,
          department: parsed.data.department,
          position: parsed.data.position.trim(),
          date_of_hire: parsed.data.date_of_hire || new Date().toISOString().slice(0, 10),
          salary_ctc: parsed.data.salary_ctc,
          salary_in_hand: parsed.data.salary_in_hand,
          salary: parsed.data.salary_ctc,
          aadhar_card_path: aadharPath,
          pan_card_path: panPath,
          bank_proof_path: bankPath,
          status: 'active_employee',
        }),
        )
        .select('*')
        .single()

      if (error) {
        res.status(500).json({ error: error.message })
        return
      }

      const contactEmail = parsed.data.email?.trim() || null
      if (contactEmail) {
        await assertEmployeeWorkEmailAvailable(orgId, contactEmail, employeeId)
      }

      const { error: contactErr } = await supabase.from('employee_contacts').upsert(
        withOrgId(orgId, {
          employee_id: employeeId,
          address: parsed.data.address.trim(),
          phone_numbers: parsed.data.phone_numbers,
          email: contactEmail,
        }),
        { onConflict: EMPLOYEE_CONTACT_CONFLICT },
      )
      if (contactErr) {
        res.status(500).json({ error: mapEmployeeContactDbError(contactErr.message, contactErr.code) })
        return
      }

      const { error: bankErr } = await supabase.from('employee_bank_details').upsert(
        withOrgId(orgId, {
          employee_id: employeeId,
          account_holder_name: parsed.data.account_holder_name.trim(),
          bank_name: parsed.data.bank_name.trim(),
          bank_branch: parsed.data.bank_branch.trim(),
          ifsc_code: parsed.data.ifsc_code.trim(),
          account_number: parsed.data.account_number.trim(),
          is_account_holder_different: parsed.data.is_account_holder_different ?? false,
          account_holder_aadhar_path: accountHolderAadharCard
            ? await uploadEmployeeFile(employeeId, 'aadhar', accountHolderAadharCard)
            : null,
        }),
        { onConflict: EMPLOYEE_BANK_CONFLICT },
      )
      if (bankErr) {
        res.status(500).json({ error: bankErr.message })
        return
      }

      if (req.appUser?.id) await logEmployeeEdit(employeeId, req.appUser.id, 'employee_created', {})

      res.status(201).json({ data })
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to create employee' })
    }
  },
)

employeesRouter.put(
  '/:id',
  requireRole('admin'),
  upload.fields([
    { name: 'aadhar_card', maxCount: 1 },
    { name: 'pan_card', maxCount: 1 },
    { name: 'bank_proof', maxCount: 1 },
  ]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const parsed = patchEmployeeRecordSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
    const aadharCard = files.aadhar_card?.[0]
    const panCard = files.pan_card?.[0]
    const bankProof = files.bank_proof?.[0]
    const hasScalarUpdates = Object.keys(parsed.data).length > 0
    const hasFileUpdates = Boolean(aadharCard || panCard || bankProof)
    if (!hasScalarUpdates && !hasFileUpdates) {
      res.status(400).json({ error: 'No fields provided to update' })
      return
    }

    const supabase = getSupabaseAdmin()
    const { data: existing } = await supabase
      .from('employees')
      .select('id, salary_ctc, salary_in_hand').eq('organization_id', orgId)
      .eq('id', req.params.id)
      .maybeSingle()
    if (!existing) {
      res.status(404).json({ error: 'Employee not found' })
      return
    }

    const nextCtc = parsed.data.salary_ctc ?? Number(existing.salary_ctc)
    const nextInHand = parsed.data.salary_in_hand ?? Number(existing.salary_in_hand)
    if (nextInHand >= nextCtc) {
      res.status(400).json({ error: 'In-hand salary must be less than CTC' })
      return
    }

    const updatePayload: JsonObj = {
      ...parsed.data,
      position: parsed.data.position?.trim(),
    }
    if (parsed.data.salary_ctc != null) {
      updatePayload.salary_ctc = parsed.data.salary_ctc
      updatePayload.salary = parsed.data.salary_ctc
    }

    try {
      if (aadharCard) updatePayload.aadhar_card_path = await uploadEmployeeFile(req.params.id, 'aadhar', aadharCard)
      if (panCard) updatePayload.pan_card_path = await uploadEmployeeFile(req.params.id, 'pan', panCard)
      if (bankProof) updatePayload.bank_proof_path = await uploadEmployeeFile(req.params.id, 'bank_proof', bankProof)
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to upload documents' })
      return
    }

    const { data, error } = await supabase
      .from('employees').update(updatePayload).eq('organization_id', orgId).eq('id', req.params.id)
      .select()
      .maybeSingle()
    if (error) {
      res.status(500).json({ error: error.message })
      return
    }
    if (!data) {
      res.status(404).json({ error: 'Employee not found' })
      return
    }

    const logDetails: JsonObj = { ...(parsed.data as JsonObj) }
    if (aadharCard) logDetails.aadhar_card_replaced = true
    if (panCard) logDetails.pan_card_replaced = true
    if (bankProof) logDetails.bank_proof_replaced = true
    if (req.appUser?.id) await logEmployeeEdit(req.params.id, req.appUser.id, 'employee_updated', logDetails)

    res.json({ data })
  },
)

employeesRouter.put(
  '/:id/contact-bank',
  requireRole('admin'),
  upload.fields([{ name: 'account_holder_aadhar_card', maxCount: 1 }]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const parsed = contactBankSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }
    const supabase = getSupabaseAdmin()
    const { data: employee } = await supabase.from('employees').select('id').eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
    if (!employee) {
      res.status(404).json({ error: 'Employee not found' })
      return
    }
    const contactEmail = parsed.data.email?.trim() || null
    if (contactEmail) {
      try {
        await assertEmployeeWorkEmailAvailable(orgId, contactEmail, req.params.id)
      } catch (e) {
        res.status(400).json({ error: e instanceof Error ? e.message : 'Invalid email' })
        return
      }
    }

    const { error: contactErr } = await supabase.from('employee_contacts').upsert(
      withOrgId(orgId, {
        employee_id: req.params.id,
        address: parsed.data.address.trim(),
        phone_numbers: parsed.data.phone_numbers,
        email: contactEmail,
        updated_at: new Date().toISOString(),
      }),
      { onConflict: EMPLOYEE_CONTACT_CONFLICT },
    )
    if (contactErr) {
      const status = contactErr.code === '23505' ? 400 : 500
      res.status(status).json({ error: mapEmployeeContactDbError(contactErr.message, contactErr.code) })
      return
    }

    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
    const accountHolderAadharCard = files.account_holder_aadhar_card?.[0]
    const payload: JsonObj = {
      employee_id: req.params.id,
      account_holder_name: parsed.data.account_holder_name.trim(),
      bank_name: parsed.data.bank_name.trim(),
      bank_branch: parsed.data.bank_branch.trim(),
      ifsc_code: parsed.data.ifsc_code.trim(),
      account_number: parsed.data.account_number.trim(),
      is_account_holder_different: parsed.data.is_account_holder_different ?? false,
      updated_at: new Date().toISOString(),
    }
    if (accountHolderAadharCard) {
      payload.account_holder_aadhar_path = await uploadEmployeeFile(req.params.id, 'aadhar', accountHolderAadharCard)
    }
    const { error: bankErr } = await supabase.from('employee_bank_details').upsert(withOrgId(orgId, payload), {
      onConflict: EMPLOYEE_BANK_CONFLICT,
    })
    if (bankErr) {
      res.status(500).json({ error: bankErr.message })
      return
    }
    if (req.appUser?.id) await logEmployeeEdit(req.params.id, req.appUser.id, 'contact_bank_updated', parsed.data as JsonObj)
    res.json({ data: { ok: true } })
  },
)

employeesRouter.post('/:id/deboard-request', requireRole('admin', 'accountant', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = deboardRequestSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: employee } = await supabase.from('employees').select('id,status').eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
  if (!employee) {
    res.status(404).json({ error: 'Employee not found' })
    return
  }
  if (employee.status === 'deboarded') {
    res.status(400).json({ error: 'Employee already deboarded' })
    return
  }
  const { data, error } = await supabase
    .from('employee_status_requests')
    .insert({
      employee_id: req.params.id,
      request_type: 'deboard',
      status: 'pending',
      initiator_user_id: req.appUser.id,
      reason_type: parsed.data.reason_type,
      reason_description: parsed.data.reason_description.trim(),
      effective_date: parsed.data.effective_date || new Date().toISOString().slice(0, 10),
      payload: {},
    })
    .select('*')
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  await logEmployeeEdit(req.params.id, req.appUser.id, 'deboard_requested', parsed.data as JsonObj)
  res.status(201).json({ data })
})

employeesRouter.post(
  '/:id/rehire-request',
  requireRole('admin', 'accountant', 'production'),
  upload.fields([
    { name: 'aadhar_card', maxCount: 1 },
    { name: 'pan_card', maxCount: 1 },
    { name: 'bank_proof', maxCount: 1 },
    { name: 'account_holder_aadhar_card', maxCount: 1 },
  ]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const parsed = rehireRequestSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const supabase = getSupabaseAdmin()
    const { data: employee } = await supabase.from('employees').select('id,status').eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
    if (!employee) {
      res.status(404).json({ error: 'Employee not found' })
      return
    }
    if (employee.status !== 'deboarded') {
      res.status(400).json({ error: 'Employee is not deboarded' })
      return
    }

    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
    const payload: JsonObj = {
      ...parsed.data,
      date_of_rehire: parsed.data.date_of_rehire || new Date().toISOString().slice(0, 10),
      documents: {},
    }
    const docs = payload.documents as JsonObj
    if (files.aadhar_card?.[0]) docs.aadhar_card_path = await uploadEmployeeFile(req.params.id, 'aadhar', files.aadhar_card[0])
    if (files.pan_card?.[0]) docs.pan_card_path = await uploadEmployeeFile(req.params.id, 'pan', files.pan_card[0])
    if (files.bank_proof?.[0]) docs.bank_proof_path = await uploadEmployeeFile(req.params.id, 'bank_proof', files.bank_proof[0])
    if (files.account_holder_aadhar_card?.[0]) {
      docs.account_holder_aadhar_path = await uploadEmployeeFile(req.params.id, 'aadhar', files.account_holder_aadhar_card[0])
    }

    const { data, error } = await supabase
      .from('employee_status_requests')
      .insert({
        employee_id: req.params.id,
        request_type: 'rehire',
        status: 'pending',
        initiator_user_id: req.appUser.id,
        reason_type: null,
        reason_description: 'Re-hire request',
        effective_date: String(payload.date_of_rehire),
        payload,
      })
      .select('*')
      .single()
    if (error) {
      res.status(500).json({ error: error.message })
      return
    }
    await logEmployeeEdit(req.params.id, req.appUser.id, 'rehire_requested', payload)
    res.status(201).json({ data })
  },
)

employeesRouter.get('/status-requests/pending/list', requireRole('admin'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('employee_status_requests')
    .select('*, employee:employees(employee_code, full_name), initiator:users!initiator_user_id(first_name,last_name,email)').eq('organization_id', orgId)
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

employeesRouter.post('/status-requests/:requestId/approve', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: request } = await supabase
    .from('employee_status_requests')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.requestId)
    .maybeSingle()
  if (!request) {
    res.status(404).json({ error: 'Request not found' })
    return
  }
  if (request.status !== 'pending') {
    res.status(400).json({ error: 'Request already processed' })
    return
  }

  if (request.request_type === 'deboard') {
    await supabase
      .from('employees').update({ status: 'deboarded', deboarded_at: request.effective_date }).eq('organization_id', orgId).eq('id', request.employee_id)
  } else {
    const payload = (request.payload ?? {}) as JsonObj
    const docs = ((payload.documents ?? {}) as JsonObj) ?? {}
    await supabase
      .from('employees').update({
        status: 'active_employee',
        deboarded_at: null,
        date_of_hire: payload.date_of_rehire,
        department: payload.department,
        position: payload.position,
        salary_ctc: payload.salary_ctc,
        salary_in_hand: payload.salary_in_hand,
        salary: payload.salary_ctc,
        ...(docs.aadhar_card_path ? { aadhar_card_path: docs.aadhar_card_path } : {}),
        ...(docs.pan_card_path ? { pan_card_path: docs.pan_card_path } : {}),
        ...(docs.bank_proof_path ? { bank_proof_path: docs.bank_proof_path } : {}),
      })
      .eq('id', request.employee_id)
    const { error: bankErr } = await supabase.from('employee_bank_details').upsert(
      withOrgId(orgId, {
        employee_id: request.employee_id,
        account_holder_name: payload.account_holder_name,
        bank_name: payload.bank_name,
        bank_branch: payload.bank_branch,
        ifsc_code: payload.ifsc_code,
        account_number: payload.account_number,
        is_account_holder_different: payload.is_account_holder_different ?? false,
        ...(docs.account_holder_aadhar_path ? { account_holder_aadhar_path: docs.account_holder_aadhar_path } : {}),
        updated_at: new Date().toISOString(),
      }),
      { onConflict: EMPLOYEE_BANK_CONFLICT },
    )
    if (bankErr) {
      res.status(500).json({ error: bankErr.message })
      return
    }
  }

  await supabase
    .from('employee_status_requests').update({
      status: 'approved',
      reviewed_by_user_id: req.appUser.id,
      reviewed_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', req.params.requestId)
  await logEmployeeEdit(request.employee_id, req.appUser.id, 'status_request_approved', {
    request_id: request.id,
    request_type: request.request_type,
  })
  res.json({ data: { ok: true } })
})

employeesRouter.post('/status-requests/:requestId/reject', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: request } = await supabase
    .from('employee_status_requests')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.requestId)
    .maybeSingle()
  if (!request) {
    res.status(404).json({ error: 'Request not found' })
    return
  }
  await supabase
    .from('employee_status_requests').update({ status: 'rejected', reviewed_by_user_id: req.appUser.id, reviewed_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', req.params.requestId)
  await logEmployeeEdit(request.employee_id, req.appUser.id, 'status_request_rejected', {
    request_id: request.id,
    request_type: request.request_type,
  })
  res.json({ data: { ok: true } })
})

employeesRouter.delete('/:id', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase.from('employees').delete().eq('organization_id', orgId).eq('id', req.params.id).select('id').maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Employee not found' })
    return
  }

  res.json({ data: { id: data.id } })
})
