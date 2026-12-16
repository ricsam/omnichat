import { expect, test } from "bun:test";
import { createElement } from "react";
import { MemoryRouter } from "react-router";
import { renderToStaticMarkup } from "react-dom/server";
import Library, { libraryExcerpt } from "../../frontend/Library";
import type { Conversation, User } from "../../shared/types";

test("search scope offers only joined channels and identifies DMs by the other people", () => {
  const user: User = {
    id: "me",
    email: "admin@example.test",
    name: "Admin",
    disabled: false,
    role: "admin",
    createdAt: new Date(0).toISOString(),
  };
  const room: Conversation = {
    id: "a",
    kind: "channel",
    name: "Planning",
    joined: true,
    memberIds: [user.id],
    description: "",
    private: false,
    muted: false,
    mentionCount: 0,
    unreadCount: 0,
    createdAt: user.createdAt,
  };
  const markup = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ["/search"] },
      createElement(Library, {
        mode: "search",
        user,
        people: new Map([
          [user.id, user],
          ["them", { ...user, id: "them", name: "Riley" }],
        ]),
        conversations: [
          room,
          { ...room, id: "b", name: "Unjoined", joined: false, memberIds: [] },
          {
            ...room,
            id: "c",
            kind: "dm",
            name: "",
            private: true,
            memberIds: [user.id, "them"],
          },
          {
            ...room,
            id: "d",
            kind: "dm",
            name: "",
            private: true,
            memberIds: [user.id],
          },
        ],
        onClose: () => {},
        onJump: () => {},
      }),
    ),
  );
  expect(markup).toContain("All conversations");
  expect(markup).toContain("#Planning");
  expect(markup).toContain("DM with Riley");
  expect(markup).toContain("DM with Admin (you)");
  expect(markup).not.toContain("Unjoined");
});

test("plain excerpts clean mentions and include matching prefixes deep in long text", () => {
  const markdown = `Scaffold ${"notes ".repeat(80)}\nCafé with @[Riley](mention:${crypto.randomUUID()})`;
  const excerpt = libraryExcerpt({ markdown, attachments: [] }, "cafe");
  expect(excerpt).toContain("Café with @Riley");
  expect(excerpt).not.toContain("mention:");
  expect(excerpt.length).toBeLessThan(183);
  expect(
    libraryExcerpt({ markdown: "x".repeat(179) + "😄", attachments: [] }, ""),
  ).toBe("x".repeat(179) + "…");
});

test("media-only results use text rather than loading media", () => {
  const attachment = {
    id: "a",
    name: "notes.txt",
    url: "/api/files/a",
    type: "text/plain",
    size: 12,
  };
  expect(libraryExcerpt({ markdown: "", attachments: [attachment] }, "")).toBe(
    "notes.txt",
  );
  expect(
    libraryExcerpt({ markdown: " ", attachments: [], giphyId: "abc" }, ""),
  ).toBe("GIF");
});
