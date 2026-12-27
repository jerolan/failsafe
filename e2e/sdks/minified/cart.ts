export interface Cart {
  items: string[];
}

// The build removes these names and lines, and the source map has them.
export function countItems(cart: Cart): number {
  const total = cart.items.length;
  return total;
}
