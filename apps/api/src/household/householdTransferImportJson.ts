import { createHash } from "node:crypto";
import { HouseholdTransferArchiveTooLargeError, type HouseholdTransferImportReader } from "./householdTransferStoreShared.js";

const BASE64_SLICE_LENGTH = 64 * 1024;
const MAX_JSON_DEPTH = 128;
export const HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES = 8 * 1024 * 1024;
export const HOUSEHOLD_TRANSFER_MAX_JSON_NODES = 150_000;

function invalid(message: string): never {
  throw new Error(`Invalid household transfer backup: ${message}`);
}

// Account the materialized JSON representation on both sides of the transfer.
// The exporter supplies empty strings for the separately streamed media values.
export class HouseholdTransferJsonBudget {
  private materializedBytes = 0;
  private nodeCount = 0;

  consumeNode(): void {
    this.nodeCount += 1;
    if (this.nodeCount > HOUSEHOLD_TRANSFER_MAX_JSON_NODES) {
      throw new HouseholdTransferArchiveTooLargeError("JSON value and key count exceeds " + HOUSEHOLD_TRANSFER_MAX_JSON_NODES);
    }
  }

  accountBytes(length: number): void {
    this.materializedBytes += length;
    if (this.materializedBytes > HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES) {
      throw new HouseholdTransferArchiveTooLargeError("materialized JSON data exceeds " + HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES + " bytes");
    }
  }

  accountValue(value: unknown, depth = 0): void {
    if (depth > MAX_JSON_DEPTH) {
      throw new HouseholdTransferArchiveTooLargeError("JSON nesting exceeds the supported depth");
    }
    this.consumeNode();
    if (typeof value === "string") {
      this.accountBytes(value.length * 2);
    } else if (Array.isArray(value)) {
      for (const element of value) this.accountValue(element ?? null, depth + 1);
    } else if (value !== null && typeof value === "object") {
      for (const [key, element] of Object.entries(value)) {
        if (element === undefined) continue;
        this.consumeNode();
        this.accountBytes(key.length * 2);
        this.accountValue(element, depth + 1);
      }
    } else {
      this.accountBytes(JSON.stringify(value ?? null).length);
    }
  }
}

// Byte positions refer to the original archive, including JSON string escapes.
// The payload is authenticated against its descriptor after the entire archive
// has been consumed and can then be reread without retaining its encoded text.
export class StagedRetainedMediaPayload {
  constructor(
    readonly start: number,
    readonly end: number,
    readonly sizeBytes: number,
    readonly sha256: string,
  ) {}
}

function whitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

class JsonBytes {
  private readonly iterator: AsyncIterator<Buffer>;
  private chunk: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private offset = 0;
  private ended = false;
  private readonly budget = new HouseholdTransferJsonBudget();
  position = 0;

  constructor(chunks: AsyncIterable<Buffer>) {
    this.iterator = chunks[Symbol.asyncIterator]();
  }

  private async available(): Promise<boolean> {
    while (this.offset === this.chunk.length && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
      } else {
        this.chunk = next.value;
        this.offset = 0;
      }
    }
    return this.offset < this.chunk.length;
  }

  async peek(): Promise<number> {
    return await this.available() ? this.chunk[this.offset]! : -1;
  }

  private advance(length: number): void {
    this.offset += length;
    this.position += length;
  }

  async take(): Promise<number> {
    const byte = await this.peek();
    if (byte < 0) invalid("unexpected end of JSON");
    this.advance(1);
    return byte;
  }

  async expect(byte: number): Promise<void> {
    if (await this.take() !== byte) invalid("unexpected JSON token");
  }

  async skipWhitespace(): Promise<void> {
    while (await this.available()) {
      const start = this.offset;
      let end = start;
      while (end < this.chunk.length && whitespace(this.chunk[end]!)) end += 1;
      this.advance(end - start);
      if (end < this.chunk.length) return;
    }
  }

  consumeNode(): void {
    this.budget.consumeNode();
  }

  private accountMaterializedJsonBytes(length: number): void {
    this.budget.accountBytes(length);
  }

  async *stringParts(): AsyncGenerator<string> {
    await this.expect(0x22);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    while (await this.available()) {
      const start = this.offset;
      let end = start;
      while (end < this.chunk.length) {
        const byte = this.chunk[end]!;
        if (byte === 0x22 || byte === 0x5c || byte < 0x20) break;
        end += 1;
      }
      if (end > start) {
        const raw = this.chunk.subarray(start, end);
        this.advance(raw.length);
        const text = decoder.decode(raw, { stream: true });
        if (text) yield text;
      }
      if (end === this.chunk.length) continue;

      const tail = decoder.decode();
      if (tail) yield tail;
      const byte = await this.take();
      if (byte === 0x22) return;
      if (byte !== 0x5c) invalid("unescaped control character in JSON string");
      const escaped = await this.take();
      let rawEscape = String.fromCharCode(escaped);
      if (escaped === 0x75) {
        for (let index = 0; index < 4; index += 1) rawEscape += String.fromCharCode(await this.take());
      }
      const decoded = JSON.parse('"\\' + rawEscape + '"') as unknown;
      if (typeof decoded !== "string") invalid("invalid JSON escape");
      yield decoded;
    }
    invalid("unterminated JSON string");
  }

  async string(): Promise<string> {
    const parts: string[] = [];
    for await (const part of this.stringParts()) {
      this.accountMaterializedJsonBytes(part.length * 2);
      parts.push(part);
    }
    return parts.join("");
  }

  async scalar(): Promise<unknown> {
    const parts: Buffer[] = [];
    let encodedLength = 0;
    while (await this.available()) {
      const start = this.offset;
      let end = start;
      while (end < this.chunk.length) {
        const byte = this.chunk[end]!;
        if (whitespace(byte) || byte === 0x2c || byte === 0x5d || byte === 0x7d) break;
        end += 1;
      }
      if (end > start) {
        encodedLength += end - start;
        if (encodedLength > HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES) {
          throw new HouseholdTransferArchiveTooLargeError("JSON scalar exceeds " + HOUSEHOLD_TRANSFER_MAX_MATERIALIZED_JSON_BYTES + " bytes");
        }
        parts.push(this.chunk.subarray(start, end));
        this.advance(end - start);
      }
      if (end < this.chunk.length) break;
    }
    const encoded = Buffer.concat(parts);
    const value: unknown = JSON.parse(encoded.toString("utf8"));
    if (value !== null && typeof value !== "boolean" && typeof value !== "number") invalid("invalid JSON scalar");
    const normalized = JSON.stringify(value ?? null);
    if (normalized === undefined) invalid("invalid JSON scalar");
    this.budget.accountBytes(normalized.length);
    return value;
  }

  async close(): Promise<void> {
    if (!this.ended) await this.iterator.return?.();
  }
}

async function* decodedBase64String(reader: JsonBytes): AsyncGenerator<Buffer> {
  let remainder = "";
  let padded = false;
  let sizeBytes = 0;
  for await (const part of reader.stringParts()) {
    const text = remainder + part;
    const complete = text.length - text.length % 4;
    for (let offset = 0; offset < complete; offset += BASE64_SLICE_LENGTH) {
      const encoded = text.slice(offset, Math.min(offset + BASE64_SLICE_LENGTH, complete));
      const bytes = Buffer.from(encoded, "base64");
      if (padded || bytes.toString("base64") !== encoded) invalid("media bytesBase64 is not canonical base64");
      padded = encoded.endsWith("=");
      sizeBytes += bytes.length;
      if (bytes.length > 0) yield bytes;
    }
    remainder = text.slice(complete);
  }
  if (remainder || sizeBytes === 0) invalid("media bytesBase64 is not canonical non-empty base64");
}

async function scanMediaPayload(reader: JsonBytes): Promise<StagedRetainedMediaPayload> {
  const start = reader.position;
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const bytes of decodedBase64String(reader)) {
    sizeBytes += bytes.length;
    hash.update(bytes);
  }
  return new StagedRetainedMediaPayload(start, reader.position, sizeBytes, hash.digest("hex"));
}

type JsonPath = readonly (string | number)[];

function isRetainedPayload(path: JsonPath): boolean {
  return path.length === 4 && (path[0] === "media" || path[0] === "pendingMedia") && path[1] === "objects"
    && typeof path[2] === "number" && path[3] === "bytesBase64";
}

async function parseValue(reader: JsonBytes, path: JsonPath): Promise<unknown> {
  if (path.length > MAX_JSON_DEPTH) invalid("JSON nesting exceeds the supported depth");
  await reader.skipWhitespace();
  reader.consumeNode();
  const byte = await reader.peek();
  if (byte === 0x22) {
    return isRetainedPayload(path) ? scanMediaPayload(reader) : reader.string();
  }
  if (byte === 0x7b) {
    await reader.take();
    const object: Record<string, unknown> = {};
    await reader.skipWhitespace();
    if (await reader.peek() === 0x7d) {
      await reader.take();
      return object;
    }
    while (true) {
      await reader.skipWhitespace();
      reader.consumeNode();
      const key = await reader.string();
      if (Object.hasOwn(object, key)) invalid("duplicate JSON object key");
      await reader.skipWhitespace();
      await reader.expect(0x3a);
      const value = await parseValue(reader, [...path, key]);
      Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
      await reader.skipWhitespace();
      const separator = await reader.take();
      if (separator === 0x7d) return object;
      if (separator !== 0x2c) invalid("expected JSON object separator");
    }
  }
  if (byte === 0x5b) {
    await reader.take();
    const array: unknown[] = [];
    await reader.skipWhitespace();
    if (await reader.peek() === 0x5d) {
      await reader.take();
      return array;
    }
    while (true) {
      array.push(await parseValue(reader, [...path, array.length]));
      await reader.skipWhitespace();
      const separator = await reader.take();
      if (separator === 0x5d) return array;
      if (separator !== 0x2c) invalid("expected JSON array separator");
    }
  }
  return reader.scalar();
}

export async function readHouseholdTransferJson(archive: HouseholdTransferImportReader): Promise<unknown> {
  const reader = new JsonBytes(archive.chunks);
  try {
    const root = await parseValue(reader, []);
    await reader.skipWhitespace();
    // Reaching EOF exhausts the staged reader and checks the archive digest.
    if (await reader.peek() !== -1 || reader.position !== archive.sizeBytes) invalid("unexpected trailing JSON data");
    return root;
  } finally {
    await reader.close();
  }
}

export async function* streamStagedRetainedMedia(
  archive: HouseholdTransferImportReader,
  payload: StagedRetainedMediaPayload,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const reader = new JsonBytes(archive.readRange(payload.start, payload.end, signal));
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let finalChunk: Buffer | undefined;
  try {
    for await (const bytes of decodedBase64String(reader)) {
      signal?.throwIfAborted();
      sizeBytes += bytes.length;
      if (sizeBytes > payload.sizeBytes) invalid("reread media exceeds its accepted size");
      hash.update(bytes);
      // A fixed-length HTTP response can complete at its declared byte count.
      // Withhold the final chunk until the source and digest are verified.
      if (sizeBytes === payload.sizeBytes) finalChunk = bytes;
      else yield bytes;
    }
    signal?.throwIfAborted();
    if (await reader.peek() !== -1 || reader.position !== payload.end - payload.start
      || sizeBytes !== payload.sizeBytes || hash.digest("hex") !== payload.sha256) {
      invalid("reread media does not match its accepted bytes");
    }
    if (finalChunk) yield finalChunk;
  } finally {
    await reader.close();
  }
}
