import assert from "node:assert/strict";
import test from "node:test";
import {
  createVllmRecoveryPhotoDetector,
  createVllmRecoveryPhotoDetectorIdentity,
} from "../vllmRecoveryPhotoDetection.js";

function completion(content: unknown): Response {
  return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
}

const context = {
  draftId: "draft-1",
  photoId: "recovery-photo-1",
  sha256: "a".repeat(64),
  originalName: "packages.jpg",
  contentType: "image/jpeg",
};

test("vLLM recovery detector sends one structured image request and keeps visible package evidence", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const detector = createVllmRecoveryPhotoDetector({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-model",
    apiKey: "test-key",
    fetcher: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer test-key");
      return completion({
        candidates: [{
          label: "Bio Vollmilch 3,8%",
          brand: "Musterhof",
          barcode: "4008400404322",
          packQuantity: { value: 1, unit: "l" },
          sourceRegion: { page: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
          confidence: 0.94,
        }],
      });
    },
  });

  const detected = await detector(Buffer.from([0xff, 0xd8, 0xff, 0x01]), context);
  assert.deepEqual(detected, [{
    label: "Bio Vollmilch 3,8%",
    brand: "Musterhof",
    barcode: "4008400404322",
    packQuantity: { value: 1, unit: "l" },
    sourceRegion: { page: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
    confidence: 0.94,
  }]);

  assert.equal(requestBody?.model, "vision-model");
  assert.equal(requestBody?.temperature, 0);
  const messages = requestBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
  const imagePart = messages[0]?.content[1] as { image_url?: { url?: string } } | undefined;
  assert.equal(
    imagePart?.image_url?.url,
    `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0x01]).toString("base64")}`,
  );
  const responseFormat = requestBody?.response_format as {
    type?: string;
    json_schema?: { name?: string; strict?: boolean; schema?: unknown };
  } | undefined;
  assert.equal(responseFormat?.type, "json_schema");
  assert.equal(responseFormat?.json_schema?.name, "grocehouse_receipt_recovery_photo_detection");
  assert.equal(responseFormat?.json_schema?.strict, true);
  assert.ok(responseFormat?.json_schema?.schema);
  const candidateSchema = (responseFormat?.json_schema?.schema as {
    properties?: { candidates?: { items?: { anyOf?: Array<{ required?: string[] }> } } };
  }).properties?.candidates?.items;
  assert.deepEqual(
    candidateSchema?.anyOf?.map((branch) => branch.required?.filter((field) => field === "label" || field === "barcode")),
    [["label"], ["barcode"]],
  );
});

test("vLLM recovery detector drops invalid regions without inventing product ids", async () => {
  const detector = createVllmRecoveryPhotoDetector({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-model",
    fetcher: async () => completion({
      candidates: [{
        barcode: "4008400404322",
        productId: "model-must-not-assign-this",
        sourceRegion: { page: 0, x: 0.9, y: 0.2, width: 0.2, height: 0.2 },
        confidence: 0.88,
      }],
    }),
  });

  const detected = await detector(Buffer.from([1, 2, 3]), context);
  assert.deepEqual(detected, [{
    barcode: "4008400404322",
    confidence: 0.88,
  }]);
});

test("vLLM recovery detector rejects candidates without identifying evidence", async () => {
  const detector = createVllmRecoveryPhotoDetector({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-model",
    fetcher: async () => completion({
      candidates: [{
        sourceRegion: { page: 0, x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
        confidence: 0.92,
      }],
    }),
  });

  await assert.rejects(
    detector(Buffer.from([1, 2, 3]), context),
    /did not match the recovery detection schema/,
  );
});

test("vLLM recovery detector accepts an explicit no-match and rejects unsupported image types", async () => {
  const detector = createVllmRecoveryPhotoDetector({
    endpoint: "http://127.0.0.1:8000/v1/chat/completions",
    model: "vision-model",
    fetcher: async () => completion({ candidates: [] }),
  });

  assert.deepEqual(await detector(Buffer.from([1]), context), []);
  await assert.rejects(
    detector(Buffer.from([1]), { ...context, contentType: "image/webp" }),
    /requires a PNG or JPEG image/,
  );
});

test("vLLM recovery detector identity changes with the configured model and stays bounded", () => {
  assert.deepEqual(createVllmRecoveryPhotoDetectorIdentity("vision-model"), {
    provider: "vllm-recovery-photo",
    providerVersion: "1:vision-model",
    retryAfterMs: 150_000,
  });
  assert.equal(createVllmRecoveryPhotoDetectorIdentity("vision-model", 60_000).retryAfterMs, 90_000);
  const longIdentity = createVllmRecoveryPhotoDetectorIdentity("m".repeat(200));
  assert.match(longIdentity.providerVersion ?? "", /^1:sha256:[0-9a-f]{32}$/);
  assert.ok((longIdentity.providerVersion?.length ?? 101) <= 100);
});
