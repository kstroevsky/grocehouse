import assert from "node:assert/strict";
import test from "node:test";
import { parseShoppingCommand, type ShoppingCommand } from "@groceries/contracts";
import { createShoppingActions, type ShoppingActionsRuntime } from "../shoppingActions";

function setup(recovery = false, completed = true) {
  const commands: ShoppingCommand[] = [];
  const messages: string[] = [];
  const activity = { busyRuns: 0, snapshotRefreshes: 0, events: [] as string[] };
  let sequence = 0;
  const runtime: ShoppingActionsRuntime = {
    async runBusy(work) {
      activity.busyRuns += 1;
      await work();
      return true;
    },
    operationId(prefix) {
      return `${prefix}-${++sequence}`;
    },
    async checkRecovery() { return recovery; },
    async submit(command) {
      assert.ok(command.request.eventAt);
      assert.deepEqual(parseShoppingCommand(command, command.request.operationId, command.request.eventAt), command);
      commands.push(command);
      activity.events.push(`submit:${command.action}`);
      return completed;
    },
    async refreshHouseholdSnapshot() {
      activity.snapshotRefreshes += 1;
      activity.events.push("refreshHouseholdSnapshot");
    },
    setMessage(message) { messages.push(message); activity.events.push(`message:${message}`); },
  };
  return { actions: createShoppingActions(runtime), commands, messages, activity, runtime };
}

test("shopping load submits a durable refresh only when no change needs recovery", async () => {
  const ready = setup();
  await ready.actions.load();
  assert.equal(ready.commands.length, 1);
  assert.equal(ready.commands[0].action, "refresh");
  assert.deepEqual(ready.messages, []);
  assert.equal(ready.activity.snapshotRefreshes, 1);

  const blocked = setup(true);
  await blocked.actions.load();
  assert.deepEqual(blocked.commands, []);
  assert.equal(blocked.activity.snapshotRefreshes, 0);
});

test("explicit shopping writes submit complete commands and report only reconciled success", async () => {
  const state = setup();
  await state.actions.add("product-yogurt");
  await state.actions.resolve("intent-milk", "completed");
  await state.actions.save("product-milk", "piece", 2, 4);
  await state.actions.remove("product-milk");
  await state.actions.refresh();
  assert.deepEqual(state.commands.map(command => command.action), ["create", "resolve", "save_rule", "remove_rule", "refresh"]);
  assert.deepEqual(state.commands[0], {
    action: "create", request: {
      operationId: "shopping-intent-create-1", eventAt: state.commands[0].request.eventAt, productId: "product-yogurt",
    },
  });
  assert.deepEqual(state.commands[2], {
    action: "save_rule", productId: "product-milk", request: {
      operationId: "minimum-stock-rule-3", eventAt: state.commands[2].request.eventAt,
      minimum: { value: 2, unit: "piece" }, target: { value: 4, unit: "piece" },
    },
  });
  assert.deepEqual(state.messages, [
    "Added to shopping list", "Shopping item updated", "Restock minimum saved",
    "Restock minimum removed", "Shopping list refreshed",
  ]);
  assert.equal(state.activity.snapshotRefreshes, 1);

  const pending = setup(false, false);
  await pending.actions.save("product-milk", "piece", 2);
  assert.equal(pending.commands.length, 1);
  assert.deepEqual(pending.messages, []);
  assert.equal(pending.activity.snapshotRefreshes, 0);
});

test("depletion replacement uses the durable movement command and only reports committed success", async () => {
  const confirmed = setup();
  await confirmed.actions.addFromDepletion("movement-consume-1");
  assert.equal(confirmed.activity.busyRuns, 1);
  assert.deepEqual(confirmed.commands, [{
    action: "depletion", movementId: "movement-consume-1",
    request: { operationId: "shopping-intent-depletion-1", eventAt: confirmed.commands[0]!.request.eventAt },
  }]);
  assert.deepEqual(confirmed.messages, ["Replacement request added to Shopping"]);

  const pending = setup(false, false);
  await pending.actions.addFromDepletion("movement-discard-2");
  assert.equal(pending.commands[0]?.action, "depletion");
  assert.deepEqual(pending.messages, []);
});

test("recipe shopping preserves preview identity, servings, overrides, and durable request metadata", async () => {
  const state = setup();
  const overrides = [
    { ingredientPath: ["sauce", "milk"], quantity: { value: 250, unit: "ml" as const } },
    { ingredientPath: ["topping", "berries"], quantity: { value: 2, unit: "piece" as const } },
  ];

  await state.actions.addRecipe({
    recipe: { id: "recipe:porridge", version: 7, name: "Oat porridge" },
    servings: 4,
  }, overrides);

  const command = state.commands[0]!;
  assert.deepEqual(command, {
    action: "recipe",
    recipeId: "recipe:porridge",
    recipeVersion: 7,
    request: {
      operationId: "recipe-shopping-1",
      eventAt: command.request.eventAt,
      servings: 4,
      overrides,
    },
  });
  assert.equal(typeof command.request.eventAt, "string");
  assert.equal(new Date(command.request.eventAt!).toISOString(), command.request.eventAt);
  assert.deepEqual(parseShoppingCommand(command, command.request.operationId, command.request.eventAt!), command);
  assert.deepEqual(state.messages, ["Added missing ingredients from Oat porridge to Shopping."]);
  assert.equal(state.activity.busyRuns, 1);
});

test("Shopping refresh reloads new household purchases after reconciliation and reports complete success", async () => {
  const state = setup();
  const visiblePurchases: string[] = [];
  state.runtime.refreshHouseholdSnapshot = async () => {
    state.activity.snapshotRefreshes += 1;
    state.activity.events.push("refreshHouseholdSnapshot");
    visiblePurchases.splice(0, visiblePurchases.length, "product-yogurt");
  };

  await state.actions.refresh();
  assert.deepEqual(visiblePurchases, ["product-yogurt"]);
  assert.deepEqual(state.activity.events, [
    "submit:refresh", "refreshHouseholdSnapshot", "message:Shopping list refreshed",
  ]);
  await state.actions.refresh();
  assert.deepEqual(visiblePurchases, ["product-yogurt"]);
  assert.equal(state.activity.snapshotRefreshes, 2);
  assert.equal(state.activity.busyRuns, 2);
});

test("Shopping refresh does not claim updated history when reconciliation is queued or snapshot sync fails", async () => {
  const queued = setup(false, false);
  await queued.actions.refresh();
  assert.deepEqual(queued.commands.map((command) => command.action), ["refresh"]);
  assert.equal(queued.activity.snapshotRefreshes, 0);
  assert.deepEqual(queued.messages, []);

  const failed = setup();
  failed.runtime.refreshHouseholdSnapshot = async () => {
    throw new Error("History sync failed");
  };
  await assert.rejects(failed.actions.refresh(), /History sync failed/);
  assert.deepEqual(failed.messages, []);
  assert.equal(failed.activity.busyRuns, 1);
});

test("explicit Shopping details remain exact in the durable command across units and pending submission", async () => {
  const state = setup();
  await state.actions.add("product-flour", { value: 2, unit: "piece" }, "  Wholegrain  ");
  await state.actions.add("product-sugar", { value: 0.75, unit: "kg" });
  await state.actions.add("product-water", { value: 500, unit: "ml" }, "");
  assert.deepEqual(state.commands.map((command) => command.action), ["create", "create", "create"]);
  assert.deepEqual(state.commands.map((command) => command.action === "create" ? {
    productId: command.request.productId,
    quantity: command.request.quantity,
    note: command.request.note,
  } : null), [
    { productId: "product-flour", quantity: { value: 2, unit: "piece" }, note: "Wholegrain" },
    { productId: "product-sugar", quantity: { value: 0.75, unit: "kg" }, note: undefined },
    { productId: "product-water", quantity: { value: 500, unit: "ml" }, note: undefined },
  ]);

  const pending = setup(false, false);
  await pending.actions.add("product-juice", { value: 1.5, unit: "l" }, "  For Sunday  ");
  assert.deepEqual(pending.commands[0].action === "create" && pending.commands[0].request.quantity,
    { value: 1.5, unit: "l" });
  assert.deepEqual(pending.commands[0].action === "create" && pending.commands[0].request.note, "For Sunday");
  assert.deepEqual(pending.messages, []);
});

test("composed Shopping additions report confirmed and queued outcomes without starting a second busy action", async () => {
  const confirmed = setup();
  assert.equal(await confirmed.actions.submitAdd("product-flour", { value: 2, unit: "kg" }, "  Baking  "), true);
  assert.equal(confirmed.commands.length, 1);
  assert.equal(confirmed.commands[0].action, "create");
  assert.equal(confirmed.commands[0].action === "create" && confirmed.commands[0].request.note, "Baking");
  assert.deepEqual(confirmed.messages, ["Added to shopping list"]);
  assert.equal(confirmed.activity.busyRuns, 0);

  const queued = setup(false, false);
  assert.equal(await queued.actions.submitAdd("product-flour", { value: 2, unit: "kg" }, "Baking"), false);
  assert.equal(queued.commands.length, 1);
  assert.deepEqual(queued.messages, []);
  assert.equal(queued.activity.busyRuns, 0);

  const failed = setup();
  failed.runtime.submit = async () => { throw new Error("offline"); };
  await assert.rejects(failed.actions.submitAdd("product-flour"), /offline/);
  assert.deepEqual(failed.messages, []);
});

test("Shopping edit preserves a versioned item change through its durable command", async () => {
  const state = setup();
  await state.actions.edit("intent-milk", "2026-12-11T10:00:00.000Z", { value: 1.5, unit: "kg" }, "  Fresh  ");
  assert.deepEqual(state.commands[0], {
    action: "edit", intentId: "intent-milk",
    request: {
      operationId: "shopping-intent-edit-1",
      eventAt: state.commands[0]?.request.eventAt,
      expectedUpdatedAt: "2026-12-11T10:00:00.000Z",
      quantity: { value: 1.5, unit: "kg" },
      note: "Fresh",
    },
  });
  assert.deepEqual(state.messages, ["Shopping item details saved"]);

  const pending = setup(false, false);
  await pending.actions.edit("intent-milk", "2026-12-11T10:00:00.000Z", null, null);
  assert.equal(pending.commands[0]?.action, "edit");
  assert.deepEqual(pending.messages, []);
});
