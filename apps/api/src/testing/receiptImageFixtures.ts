const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegStart = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const jpegEnd = Buffer.from([0xff, 0xd9]);

export function pngUploadBytes(label: string): Buffer {
  return Buffer.concat([pngSignature, Buffer.from(label)]);
}

export function jpegUploadBytes(label: string): Buffer {
  return Buffer.concat([jpegStart, Buffer.from(label), jpegEnd]);
}
