import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { channel, fixture, login, request } from "./helpers";

test("maintenance expires only stale unattached DB-owned uploads, preserves messages and frees quota", async () => {
  const f = await fixture();
  try {
    const cookie = await login(f.runtime);
    const conversation = await channel(f.runtime, cookie);
    const upload = async () => {
      const form = new FormData();
      form.append("file", new File(["pending"], "pending.txt"));
      const response = await request(
        f.runtime,
        `/api/conversations/${conversation.id}/uploads`,
        { method: "POST", cookie, body: form },
      );
      expect(response.status).toBe(201);
      return (await response.json()).attachment.id as string;
    };
    const oldPending = await upload();
    const freshPending = await upload();
    const attached = await upload();
    const posted = await request(
      f.runtime,
      `/api/conversations/${conversation.id}/messages`,
      {
        method: "POST",
        cookie,
        body: { markdown: "attached", attachmentIds: [attached] },
      },
    );
    expect(posted.status).toBe(201);
    const staleDate = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    f.runtime.store.db
      .query("UPDATE attachments SET created_at=? WHERE id IN (?,?)")
      .run(staleDate, oldPending, attached);
    const unownedFile = join(f.runtime.store.uploadsDir, "unowned.txt");
    writeFileSync(unownedFile, "do not delete unknown files");
    f.runtime.store.prune();
    expect(f.runtime.store.getAttachment(oldPending)).toBeNull();
    expect(existsSync(join(f.runtime.store.uploadsDir, oldPending))).toBe(
      false,
    );
    for (const id of [freshPending, attached]) {
      expect(f.runtime.store.getAttachment(id)).toBeTruthy();
      expect(existsSync(join(f.runtime.store.uploadsDir, id))).toBe(true);
    }
    expect(existsSync(unownedFile)).toBe(true);
    // Quota cannot become a permanent lockout: stale rows are removed even if their file was already lost.
    for (let n = 0; n < 49; n++)
      f.runtime.store.db
        .query(
          "INSERT INTO attachments(id,conversation_id,uploader_id,name,size,type,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          crypto.randomUUID(),
          conversation.id,
          f.admin.id,
          "missing-file",
          1,
          "text/plain",
          staleDate,
        );
    const form = new FormData();
    form.append("file", new File(["pending"], "pending.txt"));
    expect(
      (
        await request(
          f.runtime,
          `/api/conversations/${conversation.id}/uploads`,
          { method: "POST", cookie, body: form },
        )
      ).status,
    ).toBe(429);
    f.runtime.store.prune();
    await upload();
  } finally {
    f.cleanup();
  }
});
