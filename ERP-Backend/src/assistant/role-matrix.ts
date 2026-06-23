import type { AppRole } from '../middleware/auth.js'
import { isKnownToolName, TOOL_PERMISSION_MATRIX } from './catalog.js'
import type { RegisteredTool } from './types.js'

export function canUseTool(role: AppRole, tool: RegisteredTool): boolean {
  if (tool.roles === 'all') return true
  return tool.roles.includes(role)
}

export function canUseToolWithPermissions(
  userPermissions: string[],
  permissionBypass: boolean,
  toolName: string,
): boolean {
  if (permissionBypass) return true
  if (!isKnownToolName(toolName)) return false
  if (!userPermissions.includes('assistant.chat')) return false
  const required = TOOL_PERMISSION_MATRIX[toolName]
  return required.some((k) => userPermissions.includes(k))
}

export function filterToolsForRole(role: AppRole, tools: RegisteredTool[]): RegisteredTool[] {
  return tools.filter((t) => canUseTool(role, t))
}

export function filterToolsForPermissions(
  userPermissions: string[],
  permissionBypass: boolean,
  tools: RegisteredTool[],
): RegisteredTool[] {
  if (permissionBypass) return tools
  return tools.filter((t) => canUseToolWithPermissions(userPermissions, false, t.name))
}
