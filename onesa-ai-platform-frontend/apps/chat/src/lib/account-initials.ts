/** Local, decorative initials. No remote lookup or profile data transfer. */
export function accountInitials(value: string): string {
  const words = value.trim().split(/\s+/u).filter(Boolean).slice(0, 2);
  const initials = words.map(word => Array.from(word.toUpperCase())[0] ?? '').join('');
  return initials || '?';
}
