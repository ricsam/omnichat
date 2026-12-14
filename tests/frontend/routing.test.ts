import { expect, test } from "bun:test";
import { conversationUrl, parseView } from "../../frontend/routing";

test("workspace routes encode IDs rather than names, reject malformed or ambiguous paths", () => {
  const id = crypto.randomUUID();
  const target = crypto.randomUUID();
  for (const kind of ["channel", "dm"] as const) {
    const path = conversationUrl({ id, kind });
    expect(parseView(path)).toMatchObject({ view: "room", id });
    for (const view of ["pins", "members", "details", "huddle"])
      expect(parseView(`${path}/${view}`)).toMatchObject({ view, id });
    expect(parseView(`${path}/threads/${target}`)).toEqual({
      view: "thread",
      id,
      target,
    });
    expect(parseView(`${path}/messages/${target}`)).toEqual({
      view: "message",
      id,
      target,
    });
    for (const suffix of [
      "/threads/invalid",
      "/messages/..",
      "/foo",
      "/pins/nope",
    ])
      expect(parseView(path + suffix)).toBeNull();
  }
  expect(parseView("/search")?.view).toBe("search");
  expect(parseView("/settings/keyboard")?.view).toBe("keyboard");
  expect(parseView("/admin/authentication")?.view).toBe("authentication");
  expect(parseView("/channels/not-a-uuid")).toBeNull();
  expect(parseView("/dm/a%2Fb")).toBeNull();
});
