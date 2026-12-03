import test from "node:test";
import assert from "node:assert/strict";
import { alternativeContext } from "../src/assistant-context.js";
import { compatibleCategoryAndUnit } from "../src/domain.js";

test("alternative context contains only distinct, compatible available products and necessary list fields", () => {
  const list = {
    items: [
      {
        id: "list-item",
        name: "Rice",
        category: "Pantry",
        quantity: "1",
        unit: "kg",
        productId: "rice",
        householdId: "private-household",
        revision: 10,
        createdAt: "private-date",
      },
    ],
  };
  const available = {
    productId: "alternative-rice",
    product: { name: "Other rice", category: "pantry" },
    availability: "available",
    unit: "g",
    store: { active: true },
  };
  const result = alternativeContext(list, [
    available,
    { ...available, storeId: "another-store" },
    { ...available, productId: "drinks", unit: "l" },
    {
      ...available,
      productId: "produce",
      product: { name: "Apples", category: "Produce" },
    },
    { ...available, productId: "unavailable", availability: "unavailable" },
    { ...available, productId: "unknown", availability: "unknown" },
    { ...available, productId: "inactive", store: { active: false } },
  ]);
  assert.deepEqual(result.products, [
    {
      id: "alternative-rice",
      name: "Other rice",
      category: "pantry",
      unit: "g",
    },
  ]);
  assert.deepEqual(Object.keys(result.items[0]), [
    "id",
    "name",
    "category",
    "quantity",
    "unit",
    "productId",
    "compatibleProductIds",
  ]);
  assert.deepEqual(result.items[0].compatibleProductIds, ["alternative-rice"]);
  assert(!JSON.stringify(result).includes("private-"));
});

test("mixed lists have a separate allowed-product set for each category and unit family", () => {
  const items = [
    {
      id: "rice",
      name: "Rice",
      category: " Pantry ",
      quantity: "1",
      unit: "kg",
      productId: null,
    },
    {
      id: "oil",
      name: "Oil",
      category: "Pantry",
      quantity: "1",
      unit: "l",
      productId: null,
    },
    {
      id: "milk",
      name: "Milk",
      category: "Dairy",
      quantity: "1",
      unit: "l",
      productId: null,
    },
  ];
  const catalogue = [
    {
      productId: "rice-product",
      product: { name: "Other rice", category: "pantry" },
      unit: "g",
    },
    {
      productId: "oil-product",
      product: { name: "Other oil", category: "Pantry" },
      unit: "ml",
    },
    {
      productId: "milk-product",
      product: { name: "Other milk", category: "Dairy" },
      unit: "l",
    },
  ].map((listing) => ({
    ...listing,
    availability: "available",
    store: { active: true },
  }));
  const context = alternativeContext({ items }, catalogue);
  assert.deepEqual(
    context.items.map((item) => item.compatibleProductIds),
    [["rice-product"], ["oil-product"], ["milk-product"]],
  );
});

test("compatibility is consistent about category spacing and convertible units and fails closed for unknown units", () => {
  assert(compatibleCategoryAndUnit(" pantry ", "kg", "PANTRY", "g"));
  assert(compatibleCategoryAndUnit("Dairy", "l", "dairy", "ml"));
  assert(!compatibleCategoryAndUnit("Pantry", "kg", "Pantry", "l"));
  assert(!compatibleCategoryAndUnit("Pantry", "l", "Dairy", "l"));
  assert(!compatibleCategoryAndUnit("Pantry", "unknown", "Pantry", "unknown"));
});

test("an empty list sends no unrelated catalogue products", () => {
  assert.deepEqual(alternativeContext({ items: [] }, []), {
    items: [],
    products: [],
  });
});
