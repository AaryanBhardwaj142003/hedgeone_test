import type { AssistantLink, AssistantSource } from './types.js'

const DOC_PATTERNS: Array<{ regex: RegExp; type: string; href: (n: string) => string }> = [
  { regex: /\bSL-\d{4}-\d{5}\b/g, type: 'sales_order', href: (n) => `/dashboard/sales/orders?search=${encodeURIComponent(n)}` },
  // Detail pages use /dashboard/sales/[id] when opened from list
  { regex: /\bWO-\d{4}-\d{5}(?:-\d{3})?\b/g, type: 'work_order', href: (n) => `/dashboard/manufacturing/work-orders?search=${encodeURIComponent(n)}` },
  { regex: /\bPO-\d{4}-\d{5}\b/g, type: 'purchase_order', href: (n) => `/dashboard/purchase/orders?search=${encodeURIComponent(n)}` },
  { regex: /\bPR-\d{4}-\d{5}(?:-\d{3})?\b/g, type: 'purchase_receipt', href: (n) => `/dashboard/purchase/receipts?search=${encodeURIComponent(n)}` },
  { regex: /\bINV-\d{4}-\d{5}(?:-\d{3})?\b/g, type: 'sales_invoice', href: (n) => `/dashboard/finance/sales-invoices?search=${encodeURIComponent(n)}` },
]

export function extractSourcesAndLinks(text: string, toolPayloads: string[]): {
  sources: AssistantSource[]
  links: AssistantLink[]
} {
  const sources: AssistantSource[] = []
  const links: AssistantLink[] = []
  const seen = new Set<string>()

  const allText = [text, ...toolPayloads].join('\n')

  for (const { regex, type, href } of DOC_PATTERNS) {
    const matches = allText.match(regex) ?? []
    for (const num of matches) {
      const key = `${type}:${num}`
      if (seen.has(key)) continue
      seen.add(key)
      sources.push({ type, id: num, label: num })
      links.push({ label: `Open ${num}`, href: href(num) })
    }
  }

  if (text.toLowerCase().includes('shortage') || allText.includes('shortage')) {
    const key = 'page:shortages'
    if (!seen.has(key)) {
      seen.add(key)
      links.push({ label: 'Inventory shortages', href: '/dashboard/inventory' })
    }
  }
  if (text.toLowerCase().includes('pending approval')) {
    const key = 'page:so-pending'
    if (!seen.has(key)) {
      seen.add(key)
      links.push({
        label: 'Sales orders (pending approval)',
        href: '/dashboard/sales/orders?status=pending_approval',
      })
    }
  }

  return { sources: sources.slice(0, 20), links: links.slice(0, 12) }
}
