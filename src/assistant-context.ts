import { compatibleCategoryAndUnit } from "./domain.js";

// Send identifiers needed for reviewed proposals, not full persisted list rows.
export function alternativeContext(list: { items: any[] }, catalogue: any[]) {
  const items = list.items.map((item) => ({
    id: item.id,
    name: item.name,
    category: item.category,
    quantity: item.quantity.toString(),
    unit: item.unit,
    productId: item.productId,
  }));
  const products = new Map<
    string,
    { id: string; name: string; category: string; unit: string }
  >();
  const compatibleIds = new Map(
    items.map((item) => [item.id, new Set<string>()]),
  );
  for (const listing of catalogue) {
    if (listing.availability !== "available" || !listing.store.active) continue;
    const compatibleItems = items.filter((item) =>
      compatibleCategoryAndUnit(
        item.category,
        item.unit,
        listing.product.category,
        listing.unit,
      ),
    );
    if (!compatibleItems.length) continue;
    for (const item of compatibleItems)
      compatibleIds.get(item.id)!.add(listing.productId);
    const product = {
      id: listing.productId,
      name: listing.product.name,
      category: listing.product.category,
      unit: listing.unit,
    };
    // A product may have several stores/packages; store pricing remains server-side.
    products.set(`${product.id}:${product.unit}`, product);
  }
  return {
    items: items.map((item) => ({
      ...item,
      compatibleProductIds: [...compatibleIds.get(item.id)!],
    })),
    products: [...products.values()],
  };
}
