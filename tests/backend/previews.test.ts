import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { makePreview } from "../../backend/previews";
import type { Attachment } from "../../shared/types";
import {
  channel,
  fixture,
  login,
  request,
  user,
  type Runtime,
} from "./helpers";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function upload(
  runtime: Runtime,
  cookie: string,
  room: string,
  file: File,
) {
  const body = new FormData();
  body.append("file", file);
  const response = await request(
    runtime,
    `/api/conversations/${room}/uploads`,
    {
      method: "POST",
      cookie,
      body,
    },
  );
  expect(response.status).toBe(201);
  return (await response.json()).attachment as Attachment;
}

test("only members can preview posted images, only the uploader can preview pending images", async () => {
  const f = await fixture();
  try {
    const admin = await login(f.runtime);
    const alice = await user(f.runtime, admin, "alice");
    const bob = await user(f.runtime, admin, "bob");
    const a = await login(f.runtime, alice.email);
    const b = await login(f.runtime, bob.email);
    const room = await channel(f.runtime, a, {
      private: true,
      memberIds: [bob.id],
    });
    const source = await new Bun.Image(png).resize(960, 480).png().blob();
    const file = new File([source], "photo.png", { type: "image/png" });
    const attachment = await upload(f.runtime, a, room.id, file);
    const preview = `${attachment.url}/preview`;
    expect(attachment).toMatchObject({
      previewUrl: preview,
      previewWidth: 768,
      previewHeight: 384,
    });
    const getPreview = (cookie?: string) =>
      request(f.runtime, preview, { cookie });
    expect((await getPreview()).status).toBe(401);
    expect((await getPreview(b)).status).toBe(404);
    expect((await getPreview(a)).status).toBe(200);

    const sent = await request(
      f.runtime,
      `/api/conversations/${room.id}/messages`,
      {
        method: "POST",
        cookie: a,
        body: { markdown: "", attachmentIds: [attachment.id] },
      },
    );
    const { message } = await sent.json();
    expect(message.attachments).toEqual([attachment]);
    expect((await getPreview(admin)).status).toBe(404);
    const response = await getPreview(b);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/webp");
    expect(response.headers.get("Content-Disposition")).toBe("inline");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toContain(
      "sandbox",
    );
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await new Bun.Image(await response.blob()).metadata()).toEqual({
      format: "webp",
      width: 768,
      height: 384,
    });
    const download = await request(f.runtime, attachment.url, { cookie: b });
    expect(download.headers.get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(download.headers.get("Content-Disposition")).toStartWith(
      "attachment;",
    );
    expect(await download.bytes()).toEqual(await source.bytes());

    const { store } = f.runtime;
    const path = store.filePath(attachment.id, "preview");
    expect(existsSync(path)).toBe(true);
    await request(f.runtime, `/api/messages/${message.id}`, {
      method: "DELETE",
      cookie: a,
    });
    expect((await getPreview(a)).status).toBe(404);
    expect(existsSync(path)).toBe(false);
    const pending = await upload(f.runtime, a, room.id, file);
    store.db
      .query("UPDATE attachments SET created_at=? WHERE id=?")
      .run(new Date(0).toISOString(), pending.id);
    store.prune();
    expect(existsSync(store.filePath(pending.id, "preview"))).toBe(false);
    expect(store.getAttachment(pending.id)).toBeNull();
  } finally {
    f.cleanup();
  }
});

test("previews require matching, decodable PNG/JPEG/WebP bytes; invalid files stay downloadable", async () => {
  const f = await fixture();
  try {
    const cookie = await login(f.runtime);
    const room = await channel(f.runtime, cookie);
    for (const source of [
      await new Bun.Image(png).jpeg().blob(),
      await new Bun.Image(png).webp().blob(),
    ]) {
      const file = new File([source], "sample", { type: source.type });
      const attachment = await upload(f.runtime, cookie, room.id, file);
      expect(attachment.previewUrl).toBe(`${attachment.url}/preview`);
      expect(attachment.previewWidth).toBe(1);
      expect(attachment.previewHeight).toBe(1);
    }
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.test/remote"/></svg>';
    for (const file of [
      new File([svg], "vector.svg", { type: "image/svg+xml" }),
      new File([svg], "fake.png", { type: "image/png" }),
      new File([png.subarray(0, 40)], "truncated.png", { type: "image/png" }),
      new File([png], "mismatched.jpg", { type: "image/jpeg" }),
      new File(["https://example.test/image"], "remote.webp", {
        type: "image/webp",
      }),
    ]) {
      const attachment = await upload(f.runtime, cookie, room.id, file);
      expect(attachment).not.toHaveProperty("previewUrl");
      expect(attachment).not.toHaveProperty("previewWidth");
      expect(
        (await request(f.runtime, `${attachment.url}/preview`, { cookie }))
          .status,
      ).toBe(404);
      expect(
        (await request(f.runtime, attachment.url, { cookie })).status,
      ).toBe(200);
    }
  } finally {
    f.cleanup();
  }
});

test("preview generation bounds compressed bytes and image dimensions", async () => {
  const wide = await new Bun.Image(png).resize(8193, 1).png().blob();
  const padded = new File(
    [png, new Uint8Array(8 * 1024 * 1024)],
    "padded.png",
    { type: "image/png" },
  );
  expect(await makePreview(padded)).toBeNull();
  expect(
    await makePreview(new File([wide], "wide.png", { type: "image/png" })),
  ).toBeNull();
});
