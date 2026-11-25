import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import Fastify from "fastify";
import { installGracefulShutdown } from "../serverLifecycle.js";

test("SIGTERM drains an in-flight request before the server closes", async () => {
  const app = Fastify({ forceCloseConnections: "idle" });
  const signals = new EventEmitter();
  let releaseRequest!: () => void;
  let markStarted!: () => void;
  const requestStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const requestReleased = new Promise<void>((resolve) => {
    releaseRequest = resolve;
  });

  app.get("/slow", async () => {
    markStarted();
    await requestReleased;
    return { ok: true };
  });
  let closeFailed = false;
  const lifecycle = installGracefulShutdown(app, signals, () => {
    closeFailed = true;
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert(address && typeof address !== "string");
  const responsePromise = fetch(`http://127.0.0.1:${address.port}/slow`);
  await requestStarted;

  signals.emit("SIGTERM");
  let closed = false;
  const closePromise = lifecycle.shutdown().then(() => {
    closed = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closed, false);

  releaseRequest();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  await closePromise;
  assert.equal(closeFailed, false);
  assert.equal(closed, true);
});
