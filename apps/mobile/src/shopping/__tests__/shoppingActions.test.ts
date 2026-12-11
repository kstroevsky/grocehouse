import assert from "node:assert/strict";
import test from "node:test";
import { parseShoppingCommand, type ShoppingCommand } from "@groceries/contracts";
import { createShoppingActions, type ShoppingActionsRuntime } from "../shoppingActions";

function setup(recovery = false, completed = true) {
  const commands: ShoppingCommand[] = [];
  const messages: string[] = [];
  const activity = { busyRuns: 0 };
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
      return completed;
    },
    setMessage(message) { messages.push(message); },
  };
  return { actions: createShoppingActions(runtime), commands, messages, activity, runtime };
}

test("shopping load submits a durable refresh only when no change needs recovery", async () => {
  const ready = setup();
  await ready.actions.load();
  assert.equal(ready.commands.length, 1);
  assert.equal(ready.commands[0].action, "refresh");
  assert.deepEqual(ready.messages, []);

  const blocked = setup(true);
  await blocked.actions.load();
  assert.deepEqual(blocked.commands, []);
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

  const pending = setup(false, false);
  await pending.actions.save("product-milk", "piece", 2);
  assert.equal(pending.commands.length, 1);
  assert.deepEqual(pending.messages, []);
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
