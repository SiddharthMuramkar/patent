import sharp from "sharp";

export const drawingFormats = ["image/png", "image/jpeg"] as const;
export const maxDrawings = 24;
const maxSide = 4096;
const maxPixels = 8_388_608;
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

function staticPng(bytes: Buffer): boolean {
  if (!bytes.subarray(0, pngSignature.length).equals(pngSignature)) return false;
  for (let offset = pngSignature.length; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const kind = bytes.toString("ascii", offset + 4, offset + 8);
    offset += size + 12;
    if (offset > bytes.length || kind === "acTL") return false;
    if (kind === "IEND") return size === 0 && offset === bytes.length;
  }
  return false;
}

export async function inspectDrawing(
  bytes: Buffer, mime: typeof drawingFormats[number],
): Promise<{ width: number; height: number } | { error: string }> {
  const isPng = mime === "image/png";
  const invalid = { error: "Select a complete, static PNG or JPEG that matches the file type." };
  if (isPng ? !staticPng(bytes) : bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 ||
      bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return invalid;

  const dimensions = { error: "Reduce the drawing to at most 4096 pixels per side and 8,388,608 pixels total." };
  try {
    const image = sharp(bytes, { limitInputPixels: maxPixels, failOn: "warning", ignoreIcc: true });
    const { format, width, height } = await image.metadata();
    if (format !== (isPng ? "png" : "jpeg") || !width || !height) return invalid;
    if (width > maxSide || height > maxSide || width * height > maxPixels) return dimensions;
    // Decode all pixels before storing; headers alone do not detect a broken body.
    await image.stats();
    return { width, height };
  } catch {
    return invalid;
  }
}
