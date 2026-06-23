import type { AppRole } from '../middleware/auth.js'

export type AssistantSource = {
  type: string
  id: string
  label?: string
}

export type AssistantLink = {
  label: string
  href: string
}

export type AssistantToolStep = {
  tool: string
  status: 'running' | 'done' | 'error'
  summary?: string
}

export type AssistantChatResponse = {
  answer: string
  sources: AssistantSource[]
  links: AssistantLink[]
  toolSteps: AssistantToolStep[]
  usage?: { promptTokens: number; completionTokens: number }
}

export type PageContext = {
  pathname?: string
  entityType?: string
  entityId?: string
  documentNumber?: string
}

export type AssistantChatRequest = {
  message: string
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
  pageContext?: PageContext
}

export type ToolContext = {
  organizationId: string
  role: AppRole
  userId: string
  userName: string
  userPermissions: string[]
  permissionBypass: boolean
}

export type RegisteredTool = {
  name: string
  description: string
  parameters: Record<string, unknown>
  roles: AppRole[] | 'all'
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>
}

export type LlmMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: Array<{
        id: string
        type: 'function'
        function: { name: string; arguments: string }
      }>
    }
  | { role: 'tool'; tool_call_id: string; content: string }
