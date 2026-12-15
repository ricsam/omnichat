// Files a paste or a drop brings to the composer, to attach to the message.

// HTML with text of its own, beyond images, markup, styles and comments.
export function htmlHasText(html: string) {
  return /\S/.test(
    html
      .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
      .replace(/<(script|style|title|head|template)\b[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<[^>]*>?/g, "")
      .replace(/&(?:nbsp|#160|#xa0);/gi, " "),
  );
}

function transferFiles(data: DataTransfer | null) {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  if (files.length) return files;
  return Array.from(data.items ?? []).flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

// A copied image, screenshot or file is attached. Office documents and
// spreadsheets put a picture of copied text beside the text itself: that
// pastes as text. The HTML of a copied image is only the image.
export function pastedFiles(data: DataTransfer | null) {
  const files = transferFiles(data);
  if (!files.length || htmlHasText(data?.getData("text/html") ?? "")) return [];
  return files;
}

export const droppedFiles = transferFiles;

const extensions: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
};
const pad = (n: number) => String(n).padStart(2, "0");

// Browsers name every pasted bitmap image.png. Give it the time it was
// pasted instead, so several pastes stay apart in the conversation's files.
export function namePasted(files: File[], now = new Date()) {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
  let count = 0;
  return files.map((file) => {
    if (file.name && !/^image\.[a-z0-9]+$/i.test(file.name)) return file;
    const image = file.type.startsWith("image/");
    const extension =
      extensions[file.type] ?? /\.([a-z0-9]+)$/i.exec(file.name)?.[1];
    const name = `Pasted ${image ? "image" : "file"} ${date} at ${time}${
      count++ ? ` (${count})` : ""
    }${extension ? `.${extension}` : ""}`;
    return new File([file], name, {
      type: file.type,
      lastModified: file.lastModified,
    });
  });
}
