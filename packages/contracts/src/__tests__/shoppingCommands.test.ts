import assert from "node:assert/strict";
import test from "node:test";
import { parseShoppingCommand } from "@groceries/contracts";

const operationId = "shopping-command-1";
const eventAt = "2026-12-03T11:00:00.000Z";
const identity = { operationId, eventAt };

test("durable shopping requests retain complete payload and event identity", () => {
  const commands = [
    { action: "create", request: { ...identity, productId: "milk", quantity: { value: 1, unit: "piece" } } },
    { action: "recipe", recipeId: "recipe", recipeVersion: 1, request: { ...identity, servings: 2 } },
    { action: "depletion", movementId: "movement", request: identity },
    { action: "resolve", intentId: "intent", request: { ...identity, resolution: "completed" } },
    { action: "edit", intentId: "intent", request: { ...identity, expectedUpdatedAt: eventAt, quantity: null, note: null } },
    { action: "save_rule", productId: "milk", request: { ...identity, minimum: { value: 1, unit: "piece" }, target: { value: 2, unit: "piece" } } },
    { action: "remove_rule", productId: "milk", request: identity },
    { action: "refresh", request: identity },
  ];
  for (const command of commands) {
    assert.deepEqual(parseShoppingCommand(command, operationId, eventAt), command);
    assert.equal(parseShoppingCommand(command, "different-operation", eventAt), null);
    assert.equal(parseShoppingCommand(command, operationId, "2026-12-03T12:00:00.000Z"), null);
    assert.equal(parseShoppingCommand({ ...command, request: { ...command.request, unexpected: true } }, operationId, eventAt), null);
    assert.equal(parseShoppingCommand({ ...command, unexpected: true }, operationId, eventAt), null);
  }
  assert.equal(parseShoppingCommand({ action: "refresh", request: { operationId } }, operationId, eventAt), null);
  assert.equal(parseShoppingCommand({ action: "save_rule", productId: "milk", request: { ...identity, minimum: { value: 2, unit: "piece" }, target: { value: 1, unit: "piece" } } }, operationId, eventAt), null);
});
