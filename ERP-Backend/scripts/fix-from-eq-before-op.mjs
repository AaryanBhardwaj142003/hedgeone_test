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

function fix(content) {
  // .from('t').eq('organization_id', org).select('...')
  content = content.replace(
    /\.from\('([^']+)'\)\.eq\('organization_id',\s*([^)]+)\)\s*\n(\s*)\.select\(([^)]+)\)/g,
    ".from('$1')\n$3.select($4).eq('organization_id', $2)",
  )
  content = content.replace(
    /\.from\('([^']+)'\)\.eq\('organization_id',\s*([^)]+)\)\s*\n(\s*)\.select\(\s*\n/g,
    ".from('$1')\n$3.select(\n",
  )
  // single-line select
  content = content.replace(
    /\.from\('([^']+)'\)\.eq\('organization_id',\s*([^)]+)\)\s*\.select\(([^)]+)\)/g,
    ".from('$1').select($3).eq('organization_id', $2)",
  )
  // .from('t').eq('org').insert( -> .from('t').insert(
  content = content.replace(
    /\.from\('([^']+)'\)\.eq\('organization_id',\s*([^)]+)\)\s*\n(\s*)\.insert\(/g,
    ".from('$1')\n$3.insert(",
  )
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
