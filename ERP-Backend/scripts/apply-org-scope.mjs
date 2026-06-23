#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const SKIP = new Set(['organizations.ts', 'invitations.ts', 'platform.ts', 'me.ts', 'index.ts'])
const GLOBAL = new Set([
  'users', 'hsn_codes', 'organizations', 'organization_users',
  'organization_user_roles', 'invitations', 'platform_admins',
])

function walk(dir, prefix = '') {
  const out = []
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const rel = prefix ? `${prefix}/${name}` : name
    if (fs.statSync(p).isDirectory()) out.push(...walk(p, rel))
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(rel)
  }
  return out
}

function relPath(fileRel, target) {
  return '../'.repeat(fileRel.split('/').length - 1) + target
}

function shouldProcess(rel) {
  if (rel.startsWith('routes/')) return !SKIP.has(path.basename(rel))
  if (rel.startsWith('services/')) return true
  return ['assistant/tools/read-tools.ts', 'assistant/agent-manager.ts', 'assistant/types.ts'].includes(rel)
}

function findMatchingParen(s, openIdx) {
  let depth = 0
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i++
      while (i < s.length && s[i] !== q) {
        if (s[i] === '\\') i++
        i++
      }
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findHandlerEnd(s, bodyStart) {
  let depth = 1
  for (let i = bodyStart; i < s.length; i++) {
    const ch = s[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i++
      while (i < s.length && s[i] !== q) {
        if (s[i] === '\\') i++
        i++
      }
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return s.length
}

function patchTypesAndImports(c, fileRel) {
  c = c.replace(/import type \{ AuthedRequest \} from ['"][^'"]+['"]\n?/g, '')
  if (c.includes('AuthedRequest')) {
    const mw = relPath(fileRel, 'middleware/organization.js')
    if (!c.includes('OrgAuthedRequest')) {
      const m = [...c.matchAll(/^import .+$/gm)].pop()
      const at = m ? m.index + m[0].length + 1 : 0
      c = c.slice(0, at) + `import type { OrgAuthedRequest } from '${mw}'\n` + c.slice(at)
    }
    c = c.replace(/\bAuthedRequest\b/g, 'OrgAuthedRequest')
  }
  if (/supabase\.from\(/.test(c) && !c.includes('org-scope')) {
    const lib = relPath(fileRel, 'lib/org-scope.js')
    const m = [...c.matchAll(/^import .+$/gm)].pop()
    const at = m ? m.index + m[0].length + 1 : 0
    c = c.slice(0, at) + `import { requireOrgId, withOrgId } from '${lib}'\n` + c.slice(at)
  }
  if (c.includes('isAdmin(req.appUser)')) {
    if (!/isErpAdmin/.test(c)) {
      c = c.replace(
        /import \{([^}]+)\} from ['"][^'"]*middleware\/auth\.js['"]/,
        (x, n) => (n.includes('isErpAdmin') ? x : `import {${n}, isErpAdmin } from '../middleware/auth.js'`),
      )
    }
    c = c.replace(/isAdmin\(req\.appUser\)/g, 'isErpAdmin(req)')
  }
  return c
}

function patchSequences(c, orgVar) {
  c = c.replace(
    new RegExp(`nextSequence\\(\\s*supabase\\s*,\\s*(?!${orgVar})([^)]+)\\)`, 'g'),
    `nextSequence(supabase, ${orgVar}, $1)`,
  )
  if (orgVar === 'orgId') {
    c = c.replace(/syncSupplierSequence\(\s*supabase\s*\)/g, 'syncSupplierSequence(supabase, orgId)')
    c = c.replace(/allocateSupplierCode\(\s*supabase\s*\)/g, 'allocateSupplierCode(supabase, orgId)')
  } else {
    c = c.replace(/syncSupplierSequence\(\s*supabase\s*\)/g, 'syncSupplierSequence(supabase, organizationId)')
    c = c.replace(/allocateSupplierCode\(\s*supabase\s*\)/g, 'allocateSupplierCode(supabase, organizationId)')
  }
  return c
}

/** Insert .eq('organization_id') after .select(...) / before .update|delete on same chain */
function injectOrgFilters(c, orgVar) {
  let out = ''
  let i = 0
  const re = /\b(supabase|q|query)\s*\.from\(\s*['"]([^'"]+)['"]\s*\)/g
  let m
  while ((m = re.exec(c)) !== null) {
    out += c.slice(i, m.index)
    const table = m[2]
    const chainStart = m.index
    let pos = m.index + m[0].length

    const rest = c.slice(pos)
    const verbMatch = rest.match(/^\s*\.(select|update|delete|upsert)\s*\(/)
    if (!verbMatch) {
      out += m[0]
      i = pos
      continue
    }

    const verb = verbMatch[1]
    const openParen = pos + rest.indexOf('(')
    const closeParen = findMatchingParen(c, openParen)
    if (closeParen < 0) {
      out += c.slice(chainStart, pos)
      i = pos
      continue
    }

    let segment = c.slice(chainStart, closeParen + 1)
    pos = closeParen + 1

    if (!GLOBAL.has(table) && !segment.includes('organization_id')) {
      if (verb === 'select') {
        segment = `${segment}.eq('organization_id', ${orgVar})`
      } else {
        segment = `${m[0]}.eq('organization_id', ${orgVar})${segment.slice(m[0].length)}`
      }
    }

    out += segment
    i = pos
    re.lastIndex = pos
  }
  out += c.slice(i)
  return out
}

function addOrgIdInHandlers(c) {
  let result = ''
  let last = 0
  const re = /async\s*\(\s*req:\s*OrgAuthedRequest[^)]*\)\s*=>\s*\{/g
  let m
  while ((m = re.exec(c)) !== null) {
    result += c.slice(last, m.index)
    const openEnd = m.index + m[0].length
    const bodyEnd = findHandlerEnd(c, openEnd)
    const body = c.slice(openEnd, bodyEnd)
    result += m[0]
    if (
      (body.includes('supabase.from(') || body.includes('supabase\n    .from(')) &&
      !body.includes('requireOrgId(req)')
    ) {
      result += '\n  const orgId = requireOrgId(req)'
    }
    result += body
    last = bodyEnd
    re.lastIndex = bodyEnd
  }
  result += c.slice(last)
  return result
}

function addOrgIdInUnderscoreHandlers(c) {
  return c.replace(
    /async\s*\(\s*_req:\s*OrgAuthedRequest[^)]*\)\s*=>\s*\{(\n)/g,
    (full, nl) => {
      const idx = c.indexOf(full) // wrong - use different approach
      return full
    },
  )
}

function addOrgIdAllHandlers(c) {
  let result = ''
  let last = 0
  const re = /async\s*\(\s*_?req:\s*OrgAuthedRequest[^)]*\)\s*=>\s*\{/g
  let m
  while ((m = re.exec(c)) !== null) {
    result += c.slice(last, m.index)
    const openEnd = m.index + m[0].length
    const bodyEnd = findHandlerEnd(c, openEnd)
    const body = c.slice(openEnd, bodyEnd)
    result += m[0]
    const needs =
      body.includes('supabase.from(') ||
      body.includes('supabase\n    .from(') ||
      body.includes('nextSequence(') ||
      body.includes('syncSupplierSequence(') ||
      body.includes('allocateSupplierCode(')
    if (needs && !body.includes('requireOrgId(req)') && !body.includes('requireOrgId(_req)')) {
      const reqName = m[0].includes('_req') ? '_req' : 'req'
      result += `\n  const orgId = requireOrgId(${reqName})`
    }
    result += body
    last = bodyEnd
    re.lastIndex = bodyEnd
  }
  result += c.slice(last)
  return result
}

function addServiceOrgParam(c) {
  return c.replace(
    /export async function (\w+)\(\s*supabase: SupabaseClient,\s*(?!organizationId)/g,
    'export async function $1(supabase: SupabaseClient, organizationId: string, ',
  )
}

function process(fileRel) {
  const full = path.join(root, fileRel)
  let c = fs.readFileSync(full, 'utf8')
  const orig = c
  c = patchTypesAndImports(c, fileRel)

  if (fileRel === 'assistant/types.ts') {
    if (!c.includes('organizationId: string')) {
      c = c.replace(/export type ToolContext = \{/, 'export type ToolContext = {\n  organizationId: string')
    }
  } else if (fileRel === 'assistant/agent-manager.ts') {
    if (!c.includes("from '../lib/org-scope.js'")) {
      const line = [...c.matchAll(/^import .+$/gm)].pop()
      const at = line ? line.index + line[0].length + 1 : 0
      c = c.slice(0, at) + "import { requireOrgId } from '../lib/org-scope.js'\n" + c.slice(at)
    }
    c = c.replace(
      /const toolCtx: ToolContext = \{/,
      'const toolCtx: ToolContext = {\n    organizationId: requireOrgId(req),',
    )
  } else if (fileRel === 'assistant/tools/read-tools.ts') {
    c = c.replace(/async execute\(args\)/g, 'async execute(args, ctx)')
    c = injectOrgFilters(c, 'ctx.organizationId')
    c = c.replace(/import \{ requireOrgId, withOrgId \}[^\n]+\n/, '')
  } else if (fileRel.startsWith('routes/')) {
    c = addOrgIdAllHandlers(c)
    c = patchSequences(c, 'orgId')
    c = injectOrgFilters(c, 'orgId')
  } else if (fileRel.startsWith('services/')) {
    c = addServiceOrgParam(c)
    c = patchSequences(c, 'organizationId')
    c = injectOrgFilters(c, 'organizationId')
  }

  if (c !== orig) fs.writeFileSync(full, c)
  return c !== orig
}

const changed = walk(root).filter(shouldProcess).filter(process)
console.log('Updated', changed.length, 'files')
