import assert from "node:assert/strict";
import test from "node:test";
import { recoveryCropLayout } from "../recoveryCrop.js";

test("recovery crop maps a detector region onto the retained image", () => {
  const layout = recoveryCropLayout(
    { width: 1200, height: 800 },
    { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
  );

  assert.deepEqual(layout, {
    viewportWidth: 180,
    viewportHeight: 120,
    imageWidth: 360,
    imageHeight: 240,
    imageLeft: -90,
    imageTop: -60,
  });
});

test("recovery crop uses display-oriented portrait dimensions without remapping the region", () => {
  const layout = recoveryCropLayout(
    { width: 800, height: 1200 },
    { x: 0.25, y: 0.1, width: 0.5, height: 0.25 },
  );

  assert.deepEqual(layout, {
    viewportWidth: 160,
    viewportHeight: 120,
    imageWidth: 320,
    imageHeight: 480,
    imageLeft: -80,
    imageTop: -48,
  });
});

test("recovery crop clips provider regions that extend past the image", () => {
  const layout = recoveryCropLayout(
    { width: 1000, height: 600 },
    { x: 0.9, y: 5 / 6, width: 0.3, height: 0.5 },
  );

  assert.deepEqual(layout, {
    viewportWidth: 120,
    viewportHeight: 120,
    imageWidth: 1200,
    imageHeight: 720,
    imageLeft: -1080,
    imageTop: -600,
  });
});

test("recovery crop rejects regions outside the retained image", () => {
  assert.equal(
    recoveryCropLayout(
      { width: 1000, height: 600 },
      { x: 1.1, y: 0.1, width: 0.05, height: 0.05 },
    ),
    undefined,
  );
});

test("recovery crop rejects non-finite coordinates and invalid viewports", () => {
  assert.equal(
    recoveryCropLayout(
      { width: 1000, height: 600 },
      { x: Number.NaN, y: 0.1, width: 0.2, height: 0.2 },
    ),
    undefined,
  );
  assert.equal(
    recoveryCropLayout(
      { width: 1000, height: 600 },
      { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      { width: 0, height: 120 },
    ),
    undefined,
  );
});
