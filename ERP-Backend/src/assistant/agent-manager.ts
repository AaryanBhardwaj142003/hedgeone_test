import { buildSystemPrompt } from './prompts/system.js'
import { completeChat } from './llm-provider.js'
import type {
  AssistantChatRequest,
  AssistantChatResponse,
  AssistantToolStep,
  LlmMessage,
  ToolContext,
} from './types.js'
import { isPermissionBypass } from '../middleware/organization.js'
import { getToolsForRequest, toOpenAiTools, executeTool } from './tools/registry.js'
import { extractSourcesAndLinks } from './extract-metadata.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'

const MAX_ROUNDS = Number(process.env.ASSISTANT_MAX_TOOL_ROUNDS) || 5

export type AgentRunCallbacks = {
  onToolStart?: (step: AssistantToolStep) => void
  onToolDone?: (step: AssistantToolStep) => void
  onToken?: (chunk: string) => void
}

function userDisplayName(req: OrgAuthedRequest): string {
  const u = req.appUser!
  const parts = [u.firstName, u.lastName].filter(Boolean)
  return parts.length ? parts.join(' ') : u.email
}

function buildMessages(
  req: OrgAuthedRequest,
  body: AssistantChatRequest,
): LlmMessage[] {
  const system = buildSystemPrompt({
    role: req.appUser!.role,
    userName: userDisplayName(req),
    pageContext: body.pageContext,
  })

  const messages: LlmMessage[] = [{ role: 'system', content: system }]

  for (const h of body.history ?? []) {
    if (h.role === 'user' || h.role === 'assistant') {
      messages.push({ role: h.role, content: h.content })
    }
  }

  let userContent = body.message
  if (body.pageContext?.pathname) {
    userContent = `[Context: ${body.pageContext.pathname}${body.pageContext.documentNumber ? ` | ${body.pageContext.documentNumber}` : ''}]\n\n${userContent}`
  }

  messages.push({ role: 'user', content: userContent })
  return messages
}

export async function runAssistantChat(
  req: OrgAuthedRequest,
  body: AssistantChatRequest,
  callbacks?: AgentRunCallbacks,
): Promise<AssistantChatResponse> {
  const tools = getToolsForRequest(req)
  const openAiTools = toOpenAiTools(tools)
  const messages = buildMessages(req, body)
  const toolCtx: ToolContext = {
    organizationId: requireOrgId(req),
    role: req.appUser!.role,
    userId: req.appUser!.id,
    userName: userDisplayName(req),
    userPermissions: req.userPermissions ?? [],
    permissionBypass: isPermissionBypass(req),
  }

  const toolSteps: AssistantToolStep[] = []
  const toolPayloads: string[] = []
  let totalPrompt = 0
  let totalCompletion = 0

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const result = await completeChat({
      messages,
      tools: openAiTools,
    })

    if (result.usage) {
      totalPrompt += result.usage.prompt_tokens
      totalCompletion += result.usage.completion_tokens
    }

    const msg = result.message
    const toolCalls = msg.tool_calls

    if (!toolCalls?.length) {
      const answer = msg.content?.trim() || 'I could not generate a response.'
      const { sources, links } = extractSourcesAndLinks(answer, toolPayloads)
      return {
        answer,
        sources,
        links,
        toolSteps,
        usage: { promptTokens: totalPrompt, completionTokens: totalCompletion },
      }
    }

    messages.push({
      role: 'assistant',
      content: msg.content,
      tool_calls: toolCalls,
    })

    for (const tc of toolCalls) {
      const step: AssistantToolStep = { tool: tc.function.name, status: 'running' }
      toolSteps.push(step)
      callbacks?.onToolStart?.(step)

      const { content } = await executeTool(tc.function.name, tc.function.arguments, toolCtx)
      toolPayloads.push(content)

      step.status = 'done'
      step.summary = content.slice(0, 120)
      callbacks?.onToolDone?.(step)

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content,
      })
    }
  }

  const fallback =
    'I reached the maximum number of data lookups for this question. Please ask a more specific question or try again.'
  const { sources, links } = extractSourcesAndLinks(fallback, toolPayloads)
  return {
    answer: fallback,
    sources,
    links,
    toolSteps,
    usage: { promptTokens: totalPrompt, completionTokens: totalCompletion },
  }
}

/** Streaming: emit tool events via callbacks; final answer sent as one chunk (LLM non-stream for tool loop). */
export async function runAssistantChatStream(
  req: OrgAuthedRequest,
  body: AssistantChatRequest,
  send: (event: Record<string, unknown>) => void,
): Promise<void> {
  const response = await runAssistantChat(req, body, {
    onToolStart: (step) => send({ type: 'tool_start', tool: step.tool }),
    onToolDone: (step) => send({ type: 'tool_done', tool: step.tool, summary: step.summary }),
  })

  const words = response.answer.split(/(\s+)/)
  let buf = ''
  for (const w of words) {
    buf += w
    if (buf.length >= 24) {
      send({ type: 'token', content: buf })
      buf = ''
    }
  }
  if (buf) send({ type: 'token', content: buf })

  send({
    type: 'done',
    answer: response.answer,
    sources: response.sources,
    links: response.links,
    toolSteps: response.toolSteps,
    usage: response.usage,
  })
}
