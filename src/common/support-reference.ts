/** Copy only a server-issued opaque reference, independently of receipt validity. */
export function supportReference(value: unknown): { error_id?: string } {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value) ? { error_id: value } : {};
}
