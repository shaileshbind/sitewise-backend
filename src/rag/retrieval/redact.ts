/**
 * Search queries can contain personal data (section 11). Before a query is logged, likely identifiers are masked:
 * email addresses, card-like and long digit sequences, and phone numbers.
 */
export function redactQuery(query: string): string {
  return query
    .replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, '[email]')
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[number]')
    .replace(/\+?\d[\d ()-]{7,}\d/g, '[phone]')
    .slice(0, 1000)
}
