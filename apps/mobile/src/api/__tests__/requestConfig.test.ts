import assert from "node:assert/strict";
import test from "node:test";
import { resolveApiBaseUrl } from "../request";

test("API base defaults to loopback HTTP for local development", () => {
  assert.equal(resolveApiBaseUrl(undefined), "http://127.0.0.1:4310");
  assert.equal(resolveApiBaseUrl(" http://localhost:4310 "), "http://localhost:4310");
  assert.equal(resolveApiBaseUrl("http://[::1]:4310"), "http://[::1]:4310");
});

test("API base requires HTTPS for non-loopback hosts by default", () => {
  assert.equal(resolveApiBaseUrl("https://grocehouse.example"), "https://grocehouse.example");
  assert.throws(
    () => resolveApiBaseUrl("http://192.0.2.10:4310"),
    /must use https:\/\/ outside local development/,
  );
});

test("development builds may explicitly use remote cleartext HTTP", () => {
  assert.equal(
    resolveApiBaseUrl("http://192.0.2.10:4310", true),
    "http://192.0.2.10:4310",
  );
});

test("API base rejects non-HTTP schemes and malformed values", () => {
  assert.throws(() => resolveApiBaseUrl("file:///tmp/api"), /must use http:\/\/ or https:\/\//);
  assert.throws(() => resolveApiBaseUrl("grocehouse.example"), /must be an absolute/);
});
