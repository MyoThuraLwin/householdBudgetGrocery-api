import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createApp } from "../src/application.js";
import { systemDb as db } from "../src/db.js";
import { today } from "../src/domain.js";

test(
  "recalculations preserve history, supersede earlier approvals and retain existing purchases",
  {
    skip: process.env.RUN_SQL_TESTS !== "1",
    timeout: 60000,
  },
  async () => {
    const server = createApp().listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
    let token = "",
      householdId = "",
      userId = "";
    async function call(
      path: string,
      method = "GET",
      body?: unknown,
      status = 200,
    ) {
      const response = await fetch(url + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const result = (await response.json()) as any;
      assert.equal(
        response.status,
        status,
        `${method} ${path}: ${JSON.stringify(result)}`,
      );
      return result;
    }
    try {
      const session = await call("/auth/register", "POST", {
        email: `plan-history-${randomUUID()}@example.test`,
        password: "Private test password!2026",
        name: "Plan history test",
        householdName: "Isolated plan history test",
      });
      token = session.accessToken;
      householdId = session.user.householdId;
      userId = session.user.id;
      const fixture = await db.$transaction(async (tx) => {
        const budget = await tx.budgetMonth.create({
          data: {
            householdId,
            month: today("Pacific/Auckland").slice(0, 7),
            funds: "100",
            reserve: "0",
          },
        });
        const product = await tx.product.create({
          data: {
            householdId,
            name: "Rice",
            normalisedName: "rice",
            category: "Pantry",
          },
        });
        const source = await tx.dataSource.create({
          data: {
            householdId,
            name: "Test prices",
            type: "user",
            permission: "Test fixture only",
          },
        });
        const store = await tx.store.create({
          data: {
            householdId,
            name: "Test market",
            retailer: "Test",
            location: "",
          },
        });
        const listing = await tx.storeListing.create({
          data: {
            householdId,
            productId: product.id,
            storeId: store.id,
            sku: "rice",
            packageQuantity: "1",
            unit: "kg",
          },
        });
        await tx.priceSnapshot.create({
          data: {
            householdId,
            listingId: listing.id,
            sourceId: source.id,
            price: "5",
            observedAt: new Date(),
            availability: "available",
          },
        });
        await tx.fulfilmentRule.create({
          data: {
            householdId,
            storeId: store.id,
            mode: "pickup",
            minimum: "0",
            delivery: "0",
            travel: "0",
            source: "Test",
          },
        });
        const list = await tx.shoppingList.create({
          data: { householdId, name: "Test shop" },
        });
        await tx.shoppingListItem.create({
          data: {
            householdId,
            listId: list.id,
            productId: product.id,
            name: "Rice",
            category: "Pantry",
            quantity: "1",
            unit: "kg",
          },
        });
        return { list, budget, store };
      });
      const request = {
        listId: fixture.list.id,
        listRevision: fixture.list.revision,
        budgetId: fixture.budget.id,
        budgetRevision: fixture.budget.revision,
        storeIds: [fixture.store.id],
        chosenStoreId: fixture.store.id,
        mode: "pickup",
        maxStores: 1,
      };
      const first = await call("/optimisations", "POST", request);
      const approved = await call(
        `/shopping-plans/${first.id}/approve`,
        "POST",
        { revision: first.revision },
      );
      const purchase = await call(
        `/shopping-plans/${first.id}/purchase-draft`,
        "POST",
        { revision: approved.revision },
      );
      const second = await call(
        `/optimisations/${first.id}/recalculate`,
        "POST",
        {},
      );
      const historical = await call(`/shopping-plans/${first.id}`);
      assert.equal(historical.state, "superseded");
      assert.equal(historical.previousState, "approved");
      assert.equal(historical.supersededBy, second.id);
      assert.deepEqual(historical.best, first.best);
      assert.deepEqual(historical.request, first.request);
      assert.equal(historical.approvedAt, approved.approvedAt);
      assert.equal(second.state, "draft");
      assert.equal(
        (await call(`/shopping-plans/${second.id}`)).needsReview,
        false,
      );
      await call(
        `/shopping-plans/${first.id}/approve`,
        "POST",
        { revision: historical.revision },
        409,
      );
      await call(`/optimisations/${first.id}/recalculate`, "POST", {}, 409);
      // Returning a purchase that already exists remains safe after its source plan is superseded.
      assert.equal(
        (
          await call(`/shopping-plans/${first.id}/purchase-draft`, "POST", {
            revision: approved.revision,
          })
        ).id,
        purchase.id,
      );
      assert.equal(await db.purchase.count({ where: { householdId } }), 1);

      const secondApproved = await call(
        `/shopping-plans/${second.id}/approve`,
        "POST",
        { revision: second.revision },
      );
      await call(
        "/optimisations",
        "POST",
        { ...request, budgetRevision: 999 },
        409,
      );
      assert.equal(
        (await call(`/shopping-plans/${second.id}`)).state,
        "approved",
      );
      const third = await call("/optimisations", "POST", request);
      const secondHistorical = await call(`/shopping-plans/${second.id}`);
      assert.equal(secondHistorical.supersededBy, third.id);
      await call(
        `/shopping-plans/${second.id}/purchase-draft`,
        "POST",
        { revision: secondApproved.revision },
        409,
      );
      const history = await call("/shopping-plans");
      assert.equal(history.length, 3);
      assert.equal(
        history.filter((p: any) => p.state !== "superseded").length,
        1,
      );
      assert.equal(
        history.find((p: any) => p.id === first.id).purchaseId,
        purchase.id,
      );
      assert.equal((await call("/dashboard")).plans.length, 1);

      // Legacy snapshots have no supersession metadata. They are grouped on read as well.
      const legacy = await db.savedRecord.create({
        data: {
          householdId,
          kind: "plan",
          payload: JSON.stringify({ ...third, state: "draft" }),
          createdAt: new Date(Date.now() - 10000),
        },
      });
      assert.equal(
        (await call(`/shopping-plans/${legacy.id}`)).state,
        "superseded",
      );
      await call(
        `/shopping-plans/${legacy.id}/approve`,
        "POST",
        { revision: 1 },
        409,
      );
      assert.equal(
        (await call("/shopping-plans?pageSize=1&page=4"))[0].state,
        "superseded",
      );
      const fourth = await call(
        `/optimisations/${third.id}/recalculate`,
        "POST",
        {},
      );
      assert.equal(
        (await call(`/shopping-plans/${legacy.id}`)).supersededBy,
        fourth.id,
      );
    } finally {
      // This test owns one newly registered household; never delete existing user data.
      if (householdId) {
        for (const model of [
          "purchaseLine",
          "purchase",
          "savedRecord",
          "shoppingListItem",
          "shoppingList",
          "priceSnapshot",
          "storeListing",
          "fulfilmentRule",
          "store",
          "product",
          "dataSource",
          "budgetMonth",
        ] as const)
          await (db[model] as any).deleteMany({ where: { householdId } });
        await db.authSession.deleteMany({ where: { userId } });
        await db.user.deleteMany({ where: { id: userId, householdId } });
        await db.household.delete({ where: { id: householdId } });
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.$disconnect();
    }
  },
);
