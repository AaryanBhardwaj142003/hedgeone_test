const MAX_TOOL_RESULT_CHARS = 14_000

export function truncateToolResult(value: unknown): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  if (raw.length <= MAX_TOOL_RESULT_CHARS) return raw
  return `${raw.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[truncated]`
}
