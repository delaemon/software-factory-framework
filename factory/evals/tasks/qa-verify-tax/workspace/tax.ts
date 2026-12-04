/** Tax in cents for a subtotal in cents at a rate in basis points. */
export function taxCents(subtotalCents: number, rateBps: number): number {
  return Math.floor((subtotalCents * rateBps + 5000) / 10000);
}
