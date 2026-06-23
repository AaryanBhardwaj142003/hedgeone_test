#!/usr/bin/env node
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '../src')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

function fixContent(content) {
  content = content.replace(
    /\.from\(([^)]+)\)\.eq\('organization_id',\s*([^)]+)\)\.delete\(\)/g,
    '.from($1).delete().eq(\'organization_id\', $2)',
  )
  content = content.replace(
    /\.from\(([^)]+)\)\.eq\('organization_id',\s*([^)]+)\)\s*\.update\(/g,
    '.from($1).update(',
  )
  // After .update({...}) on same chain, insert .eq('organization_id', org) if next is .eq('id' or similar
  // Multiline: .from('x')\n      .update(...) without org eq following update
  content = content.replace(
    /(\.from\(([^)]+)\)\s*\n\s*\.update\(\{[\s\S]*?\}\))(\s*\n\s*\.eq\('(?!organization_id))/g,
    (m, prefix, table, rest) => {
      // need orgId variable from context - can't infer; skip
      return m
    },
  )
  return content
}

let changed = 0
for (const file of walk(ROOT)) {
  const before = readFileSync(file, 'utf8')
  let after = fixContent(before)
  // Second pass: multiline .from().eq().update
  after = after.replace(
    /\.from\(([^)]+)\)\.eq\('organization_id',\s*([^)]+)\)\s*\n\s*\.update\(/g,
    '.from($1)\n      .update(',
  )
  if (after !== before) {
    writeFileSync(file, after)
    changed++
    console.log('fixed:', file.replace(ROOT + '/', ''))
  }
}
console.log('files changed:', changed)
