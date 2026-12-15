import { expect, test } from "bun:test";
import {
  droppedFiles,
  htmlHasText,
  namePasted,
  pastedFiles,
} from "../../frontend/composer-files";

// A clipboard as browsers present it to a paste or drop handler.
function clipboard(files: File[], data: Record<string, string> = {}) {
  return {
    files,
    items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
    types: [...(files.length ? ["Files"] : []), ...Object.keys(data)],
    getData: (type: string) => data[type] ?? "",
  } as unknown as DataTransfer;
}
const png = new File([new Uint8Array([137, 80, 78, 71])], "image.png", {
  type: "image/png",
});

test("only HTML with text of its own counts as text", () => {
  expect(htmlHasText("")).toBe(false);
  // Chrome's Copy image: the image and its address, no text.
  expect(
    htmlHasText(`<meta charset='utf-8'><img src="https://example.test/a.png">`),
  ).toBe(false);
  expect(htmlHasText("<html><body><br>&nbsp;<!-- note --></body></html>")).toBe(
    false,
  );
  expect(
    htmlHasText(
      "<html><head><style>td { color: red }</style><title>Sheet</title></head><body><table><tr><td>42</td></tr></table></body></html>",
    ),
  ).toBe(true);
  expect(htmlHasText("<p>Hello</p>")).toBe(true);
});

test("pasted images and files attach, while copied text keeps pasting as text", () => {
  // A screenshot.
  expect(pastedFiles(clipboard([png]))).toEqual([png]);
  // An image copied from a web page.
  expect(
    pastedFiles(
      clipboard([png], {
        "text/html": `<img src="https://example.test/a.png">`,
      }),
    ),
  ).toEqual([png]);
  // A file copied in a file manager, with its name as text.
  const pdf = new File(["%PDF"], "brief.pdf", { type: "application/pdf" });
  expect(pastedFiles(clipboard([pdf], { "text/plain": "brief.pdf" }))).toEqual([
    pdf,
  ]);
  // Spreadsheet cells come with a picture of them: paste the cells.
  expect(
    pastedFiles(
      clipboard([png], {
        "text/plain": "42\t43",
        "text/html": "<table><tr><td>42</td><td>43</td></tr></table>",
      }),
    ),
  ).toEqual([]);
  expect(pastedFiles(clipboard([], { "text/plain": "Just words" }))).toEqual(
    [],
  );
  expect(pastedFiles(null)).toEqual([]);
});

test("files only listed as items are found too", () => {
  const data = clipboard([png]);
  Object.defineProperty(data, "files", { value: [] });
  expect(droppedFiles(data)).toEqual([png]);
  expect(pastedFiles(data)).toEqual([png]);
});

test("pasted bitmaps are named after the time they were pasted", () => {
  const at = new Date(2026, 11, 15, 9, 5, 7);
  const jpeg = new File(["x"], "image.jpeg", { type: "image/jpeg" });
  const named = new File(["x"], "diagram.png", { type: "image/png" });
  const blob = new File(["x"], "", { type: "application/octet-stream" });
  const [first, second, kept, file] = namePasted([png, jpeg, named, blob], at);
  expect(first.name).toBe("Pasted image 2026-12-15 at 09.05.07.png");
  expect(first.type).toBe("image/png");
  expect(first.size).toBe(png.size);
  expect(second.name).toBe("Pasted image 2026-12-15 at 09.05.07 (2).jpg");
  expect(kept).toBe(named);
  expect(file.name).toBe("Pasted file 2026-12-15 at 09.05.07 (3)");
});
