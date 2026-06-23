/** True when PostgREST/Postgres reports a missing column, table, or enum. */
export function isSchemaNotReadyError(message: string): boolean {
  const m = message.toLowerCase()
  return (
    m.includes('does not exist') ||
    m.includes('could not find the') ||
    m.includes('schema cache') ||
    m.includes('undefined column')
  )
}
