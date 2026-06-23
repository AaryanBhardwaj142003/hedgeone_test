#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '../src')
const GLOBAL = new Set(['users', 'hsn_codes', 'organizations', 'platform_admins', 'organization_user_roles'])

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

function fix(content) {
  // multiline .from('t').update(...).eq('not org')
  content = content.replace(
    /(\.from\('([^']+)'\)\s*\n\s*\.update\([\s\S]*?\))(\s*\n\s*\.eq\('(?!organization_id))/g,
    (m, prefix, table, after) => {
      if (GLOBAL.has(table)) return m
      if (prefix.includes("eq('organization_id'")) return m
      return `${prefix}\n      .eq('organization_id', orgId)${after}`
    },
  )
  // single-line .from('t').update({...}).eq(
  content = content.replace(
    /\.from\('([^']+)'\)\.update\((\{[^}]+\}|[^)]+)\)\s*\.eq\('(?!organization_id)/g,
    (m, table, upd) => {
      if (GLOBAL.has(table)) return m
      return `.from('${table}').update(${upd}).eq('organization_id', orgId).eq('`
    },
  )
  // .from('t').update({ multiline }).eq on same line chain
  return content
}

let n = 0
for (const file of walk(ROOT)) {
  const before = readFileSync(file, 'utf8')
  const after = fix(before)
  if (after !== before) {
    writeFileSync(file, after)
    n++
    console.log(file.replace(ROOT + '/', ''))
  }
}
console.log('changed', n)
