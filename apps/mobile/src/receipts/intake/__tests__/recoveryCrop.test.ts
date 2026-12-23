import assert from "node:assert/strict";
import test from "node:test";
import { recoveryCropLayout, receiptPriceLayout, priceDetailLayout } from "../recoveryCrop.js";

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

test("the receipt strip includes the label and the paired amount at different heights", () => {
  const size = { width: 2252, height: 4000 };
  const label = { x: 0.23, y: 0.16, width: 0.19, height: 0.016 };
  const price = { x: 0.61, y: 0.14, width: 0.06, height: 0.015 };
  const layout = receiptPriceLayout(size, label, price, 320)!;
  assert.ok(layout);
  const { crop, highlight } = layout;
  assert.ok(crop.viewportWidth <= 320.001 && crop.viewportHeight <= 158);
  for (const box of [label, price]) {
    assert.ok(crop.imageLeft + box.x * crop.imageWidth >= 0);
    assert.ok(crop.imageTop + box.y * crop.imageHeight >= 0);
    assert.ok(crop.imageLeft + (box.x + box.width) * crop.imageWidth <= crop.viewportWidth);
    assert.ok(crop.imageTop + (box.y + box.height) * crop.imageHeight <= crop.viewportHeight);
  }
  assert.equal(highlight.left + 3, crop.imageLeft + price.x * crop.imageWidth);
  assert.equal(highlight.top + 3, crop.imageTop + price.y * crop.imageHeight);
  assert.equal(receiptPriceLayout(size, label, { ...price, x: 0.98 }, 320), undefined);
  assert.equal(receiptPriceLayout(size, label, { ...price, y: NaN }, 320), undefined);
  assert.equal(receiptPriceLayout(size, label, price, 0), undefined);
});

test("price magnification centers the original digits and leaves room for a faint sign", () => {
  const size = { width: 2736, height: 3648 };
  const label = { x: 0.18, y: 0.3, width: 0.24, height: 0.018 };
  for (const width of [240, 310, 700]) {
    for (const price of [
      { x: 0.7, y: 0.29, width: 0.062, height: 0.019 },
      { x: 0.94, y: 0.31, width: 0.06, height: 0.02 },
    ]) {
      const { crop } = receiptPriceLayout(size, label, price, width)!;
      const zoom = priceDetailLayout(crop, price, width)!;
      assert.ok(zoom.scale > 1 && zoom.scale <= 5);
      assert.ok(zoom.viewportWidth <= width + 1e-6 && zoom.viewportHeight <= 132.000001);
      const project = (v: number, size: number, offset: number) =>
        offset + size / 2 + (v - 0.5) * size * zoom.scale;
      const left = project(price.x, crop.imageWidth, zoom.left);
      const right = project(price.x + price.width, crop.imageWidth, zoom.left);
      const top = project(price.y, crop.imageHeight, zoom.top);
      const bottom = project(price.y + price.height, crop.imageHeight, zoom.top);
      assert.ok(left > 0 && right < zoom.viewportWidth && top > 0 && bottom < zoom.viewportHeight);
      assert.ok(Math.abs(left + right - zoom.viewportWidth) < 1e-6);
      assert.ok(Math.abs(top + bottom - zoom.viewportHeight) < 1e-6);
      assert.ok(left >= (bottom - top) / 2 - 1e-6);
      assert.equal(priceDetailLayout(crop, price, 0), undefined);
      assert.equal(priceDetailLayout(crop, { ...price, width: 0 }, width), undefined);
    }
  }
});

test("the weight line expands the photo without moving the highlight off the charge", () => {
  const size = { width: 1000, height: 2000 };
  const name = { x: 0.1, y: 0.2, width: 0.3, height: 0.025 };
  const price = { ...name, x: 0.75, width: 0.15 };
  const weight = { ...name, x: 0.15, y: 0.23, width: 0.5 };
  const { crop, highlight } = receiptPriceLayout(size, name, price, 310, weight)!;
  assert.ok(crop.imageTop + (weight.y + weight.height) * crop.imageHeight <= crop.viewportHeight);
  assert.equal(highlight.top + 3, crop.imageTop + price.y * crop.imageHeight);
  assert.equal(highlight.left + 3, crop.imageLeft + price.x * crop.imageWidth);
  assert.equal(receiptPriceLayout(size, name, price, 310, { ...weight, y: 1 }), undefined);
});
