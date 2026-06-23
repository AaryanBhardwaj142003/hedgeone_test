#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROUTES = join(import.meta.dirname, '../src/routes')
const SKIP = new Set(['organizations.ts', 'invitations.ts', 'platform.ts', 'me.ts'])

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts') && !SKIP.has(name)) out.push(p)
  }
  return out
}

function fixFile(content) {
  // async (req, res) => { ... orgId without requireOrgId in first 800 chars of handler
  return content.replace(
    /(Router\.\w+\([^)]*async\s*\(\s*req(?::\s*OrgAuthedRequest)?\s*,\s*res[^)]*\)\s*=>\s*\{)(\s*\n)/g,
    (m, head, nl) => head + nl,
  )
}

function injectRequireOrgId(content) {
  const lines = content.split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    out.push(lines[i])
    const handlerMatch = lines[i].match(/async\s*\(\s*req(?::\s*OrgAuthedRequest)?\s*,\s*res/)
    if (handlerMatch && lines[i].includes('=>')) {
      // collect handler body start
      let j = i + 1
      let depth = (lines[i].match(/\{/g) || []).length - (lines[i].match(/\}/g) || []).length
      const bodyStart = j
      let hasRequire = false
      let usesOrgId = false
      const chunk = []
      while (j < lines.length && depth > 0) {
        chunk.push(lines[j])
        if (lines[j].includes('requireOrgId(req')) hasRequire = true
        if (/\borgId\b/.test(lines[j]) && !lines[j].includes('requireOrgId')) usesOrgId = true
        depth += (lines[j].match(/\{/g) || []).length
        depth -= (lines[j].match(/\}/g) || []).length
        j++
      }
      if (usesOrgId && !hasRequire) {
        // insert after opening brace line (bodyStart)
        const insertLine = '  const orgId = requireOrgId(req)'
        if (lines[bodyStart] && !lines[bodyStart].includes(insertLine.trim())) {
          out.push(insertLine)
        }
      }
      for (const l of chunk) out.push(l)
      i = j
      continue
    }
    i++
  }
  return out.join('\n')
}

// Simpler: if file uses orgId and imports requireOrgId, add to handlers missing it
for (const file of walk(ROUTES)) {
  let content = readFileSync(file, 'utf8')
  if (!content.includes('requireOrgId') || !content.includes('orgId')) continue
  if (!content.includes("from '../lib/org-scope.js'") && !content.includes('from "../lib/org-scope.js"')) {
    if (content.includes('orgId')) {
      content = content.replace(
        /^(import .+\n)(?!import.*org-scope)/m,
        "$1import { requireOrgId } from '../lib/org-scope.js'\n",
      )
    }
  }
  const before = content
  // Add OrgAuthedRequest to handlers: async (req, res) when file has OrgAuthedRequest import
  if (content.includes('OrgAuthedRequest')) {
    content = content.replace(/async \(req, res\)/g, 'async (req: OrgAuthedRequest, res)')
  }
  // For each `async (req: OrgAuthedRequest, res) => {` block without requireOrgId in next 5 lines, inject
  content = content.replace(
    /async \(req: OrgAuthedRequest, res[^)]*\) => \{\n(?!\s*const orgId = requireOrgId)/g,
    (m) => m + '  const orgId = requireOrgId(req)\n',
  )
  if (content !== before) {
    writeFileSync(file, content)
    console.log('injected requireOrgId:', file.split('/').pop())
  }
}
