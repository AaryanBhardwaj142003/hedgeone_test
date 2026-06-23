import type { LlmMessage } from './types.js'

export type OpenAiToolDef = {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export type LlmCompletionResult = {
  message: {
    role: 'assistant'
    content: string | null
    tool_calls?: Array<{
      id: string
      type: 'function'
      function: { name: string; arguments: string }
    }>
  }
  usage?: { prompt_tokens: number; completion_tokens: number }
}

export class LlmRateLimitError extends Error {
  readonly retryAfterSec?: number

  constructor(message: string, retryAfterSec?: number) {
    super(message)
    this.name = 'LlmRateLimitError'
    this.retryAfterSec = retryAfterSec
  }
}

function parseRetryAfterSec(res: Response, body: unknown): number | undefined {
  const header = res.headers.get('retry-after')
  if (header) {
    const n = Number(header)
    if (Number.isFinite(n) && n > 0) return Math.ceil(n)
  }
  if (body && typeof body === 'object') {
    const err = (body as { error?: Record<string, unknown> }).error
    if (err && typeof err === 'object') {
      const details = err.details as Array<{ retryDelay?: string }> | undefined
      const delay = details?.[0]?.retryDelay
      if (typeof delay === 'string' && delay.endsWith('s')) {
        const sec = Number(delay.slice(0, -1))
        if (Number.isFinite(sec)) return Math.ceil(sec)
      }
    }
  }
  return undefined
}

function parseLlmErrorMessage(status: number, body: unknown, rawText: string): string {
  if (body && typeof body === 'object') {
    const root = body as Record<string, unknown>
    const err = root.error
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>
      const msg = e.message ?? e.status
      if (typeof msg === 'string' && msg.trim()) return msg
    }
    if (typeof root.message === 'string' && root.message.trim()) return root.message
  }
  if (status === 429) {
    return 'Gemini rate limit or quota exceeded. Wait a minute and try again, use a lighter model (gemini-2.0-flash-lite), or enable billing in Google AI Studio.'
  }
  return rawText.slice(0, 300) || `LLM HTTP ${status}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchCompletionOnce(
  baseUrl: string,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<{ res: Response; parsed: unknown; rawText: string }> {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const rawText = await res.text()
  let parsed: unknown = null
  try {
    parsed = rawText ? JSON.parse(rawText) : null
  } catch {
    parsed = null
  }
  return { res, parsed, rawText }
}

export async function completeChat(input: {
  messages: LlmMessage[]
  tools?: OpenAiToolDef[]
  model?: string
}): Promise<LlmCompletionResult> {
  const apiKey = process.env.LLM_API_KEY
  if (!apiKey) {
    throw new Error('LLM_API_KEY is not configured on the server')
  }

  const model = input.model ?? process.env.LLM_MODEL ?? 'gpt-4o-mini'
  const baseUrl = (process.env.LLM_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '')

  const body: Record<string, unknown> = {
    model,
    messages: input.messages,
    temperature: 0.2,
  }
  if (input.tools?.length) {
    body.tools = input.tools
    body.tool_choice = 'auto'
  }

  const maxRetries = Number(process.env.LLM_RETRY_ON_429 ?? 3)
  let lastError: Error | null = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const { res, parsed, rawText } = await fetchCompletionOnce(baseUrl, apiKey, body)

    if (res.ok) {
      const data = parsed as {
        choices?: Array<{ message?: LlmCompletionResult['message'] }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      const choice = data?.choices?.[0]?.message
      if (!choice) throw new Error('LLM returned no message')
      return {
        message: choice,
        usage: data.usage
          ? {
              prompt_tokens: data.usage.prompt_tokens ?? 0,
              completion_tokens: data.usage.completion_tokens ?? 0,
            }
          : undefined,
      }
    }

    const msg = parseLlmErrorMessage(res.status, parsed, rawText)
    lastError = new Error(msg)

    if (res.status === 429 && attempt < maxRetries) {
      const retryAfter =
        parseRetryAfterSec(res, parsed) ??
        Math.min(60, 2 ** attempt * 2)
      if (process.env.NODE_ENV === 'development') {
        console.warn(`[assistant] LLM 429, retry ${attempt + 1}/${maxRetries} in ${retryAfter}s`)
      }
      await sleep(retryAfter * 1000)
      continue
    }

    if (res.status === 429) {
      throw new LlmRateLimitError(msg, parseRetryAfterSec(res, parsed))
    }

    throw lastError
  }

  throw lastError ?? new Error('LLM request failed')
}
