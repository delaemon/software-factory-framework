export function shippingCents(subtotalCents: number): number {
  return subtotalCents >= 3000 ? 0 : 499;
}
