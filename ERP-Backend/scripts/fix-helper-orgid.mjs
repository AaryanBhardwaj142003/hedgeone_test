#!/usr/bin/env node
/**
 * Add orgId param to module-level helpers that reference orgId without defining it.
 * Add requireOrgId to route handlers that use orgId but lack it.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '../src/routes')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts') && !['organizations.ts', 'invitations.ts', 'platform.ts', 'me.ts'].includes(name))
      out.push(p)
  }
  return out
}

function fixHelpers(content) {
  // const name = async (a, b) => { ... orgId ... } without orgId in params
  content = content.replace(
    /const (\w+) = async \(([^)]*)\) => \{([^}]*(?:\{[^}]*\}[^}]*)*)\}/gs,
    (match, name, params, body) => {
      if (!body.includes('orgId')) return match
      if (params.includes('orgId') || params.includes('organizationId')) return match
      const newParams = params.trim() ? `orgId: string, ${params}` : 'orgId: string'
      return `const ${name} = async (${newParams}) => {${body}}`
    },
  )
  content = content.replace(
    /async function (\w+)\(([^)]*)\) \{/g,
    (match, name, params, offset) => {
      // only patch if function body near match uses orgId - skip for now, use manual list
      return match
    },
  )
  return content
}

function addRequireOrgIdToHandlers(content) {
  // Handler: async (req: OrgAuthedRequest, res) => { ... orgId ... without requireOrgId
  return content.replace(
    /(async \([^)]*OrgAuthedRequest[^)]*\) => \{)\n(?![\s\S]*?const orgId = requireOrgId)/g,
    (m) => m,
  )
}

for (const file of walk(ROOT)) {
  let content = readFileSync(file, 'utf8')
  const before = content
  content = fixHelpers(content)
  if (content !== before) {
    writeFileSync(file, content)
    console.log('patched helpers:', file.split('/').pop())
  }
}
