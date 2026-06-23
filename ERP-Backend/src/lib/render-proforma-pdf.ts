import { existsSync } from 'node:fs'
import puppeteer from 'puppeteer-core'

/**
 * Resolve Chrome/Chromium — puppeteer-core does not bundle a browser (smaller install; use system Chrome).
 */
function resolveChromeExecutable(): string {
  const env = process.env.PUPPETEER_EXECUTABLE_PATH
  if (env && existsSync(env)) return env

  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }

  throw new Error(
    'Could not find Chrome/Chromium for PDF generation. Install Google Chrome, or set PUPPETEER_EXECUTABLE_PATH to the browser binary.',
  )
}

/**
 * Renders full HTML (inline CSS) to A4 PDF via headless Chromium.
 */
export async function htmlToPdfBuffer(html: string): Promise<Buffer> {
  const executablePath = resolveChromeExecutable()
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  })
  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 })
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
    })
    return Buffer.from(pdf)
  } finally {
    await browser.close()
  }
}
