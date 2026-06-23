import { filterToolsForPermissions, filterToolsForRole } from '../role-matrix.js'
import type { AppRole } from '../../middleware/auth.js'
import { isPermissionBypass, type OrgAuthedRequest } from '../../middleware/organization.js'
import type { OpenAiToolDef } from '../llm-provider.js'
import type { RegisteredTool, ToolContext } from '../types.js'
import { isKnownToolName } from '../catalog.js'
import { logToolCall } from '../audit.js'
import { truncateToolResult } from '../truncate.js'
import { readTools, getToolByName } from './read-tools.js'

export function getToolsForRole(role: AppRole): RegisteredTool[] {
  return filterToolsForRole(role, readTools)
}

export function getToolsForRequest(req: OrgAuthedRequest): RegisteredTool[] {
  if (isPermissionBypass(req)) {
    return readTools
  }
  return filterToolsForPermissions(req.userPermissions ?? [], false, readTools)
}

export function toOpenAiTools(tools: RegisteredTool[]): OpenAiToolDef[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }))
}

export async function executeTool(
  name: string,
  argsJson: string,
  ctx: ToolContext,
): Promise<{ content: string; forbidden?: boolean }> {
  if (!isKnownToolName(name)) {
    return { content: JSON.stringify({ error: `Unknown tool: ${name}` }) }
  }

  const tool = getToolByName(name)
  if (!tool) {
    return { content: JSON.stringify({ error: `Tool not registered: ${name}` }) }
  }

  const allowed = ctx.permissionBypass
    ? [tool]
    : filterToolsForPermissions(ctx.userPermissions ?? [], false, [tool])
  if (allowed.length === 0) {
    logToolCall({
      userId: ctx.userId,
      role: ctx.role,
      tool: name,
      params: {},
      ok: false,
      error: 'forbidden',
    })
    return {
      content: JSON.stringify({ error: 'You do not have permission to use this tool.' }),
      forbidden: true,
    }
  }

  let args: Record<string, unknown> = {}
  try {
    args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {}
  } catch {
    return { content: JSON.stringify({ error: 'Invalid tool arguments JSON' }) }
  }

  try {
    const result = await tool.execute(args, ctx)
    logToolCall({ userId: ctx.userId, role: ctx.role, tool: name, params: args, ok: true })
    return { content: truncateToolResult(result) }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    logToolCall({
      userId: ctx.userId,
      role: ctx.role,
      tool: name,
      params: args,
      ok: false,
      error: msg,
    })
    return { content: JSON.stringify({ error: msg }) }
  }
}
