// Bound both the compressed upload and the native decoder's pixel allocation.
const maxBytes = 8 * 1024 * 1024;
const maxPixels = 4096 * 3072;
const maxEdge = 8192;
const previewEdge = 768;
const rasterTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
let activeDecodes = 0;

export async function makePreview(file: File) {
  // Bun's multipart parser may infer a type or leave it empty (e.g. an
  // extensionless WebP). An available type is a hint, never proof of format.
  const hint = file.type === "application/octet-stream" ? "" : file.type;
  // Previews are optional; leave uploads download-only rather than queueing
  // unbounded decode work in the single app process.
  if (
    activeDecodes >= 2 ||
    file.size > maxBytes ||
    (hint && !rasterTypes.has(hint))
  )
    return null;

  activeDecodes++;
  try {
    const image = new Bun.Image(file, { maxPixels });
    const { format, width, height } = await image.metadata();
    const detected = `image/${format}`;
    if (
      !rasterTypes.has(detected) ||
      (hint && hint !== detected) ||
      width > maxEdge ||
      height > maxEdge
    )
      return null;

    // Only serve a successful re-encode inline, never user-supplied bytes.
    const blob = await image
      .resize(previewEdge, previewEdge, {
        fit: "inside",
        withoutEnlargement: true,
        filter: "bilinear",
      })
      .webp({ quality: 82 })
      .blob();
    if (blob.size > 512 * 1024) return null;
    return { blob, width: image.width, height: image.height };
  } catch {
    // Unknown or malformed images are still valid downloadable attachments.
    return null;
  } finally {
    activeDecodes--;
  }
}
