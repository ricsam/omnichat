import {
  test,
  expect,
  type Browser,
  type Cookie,
  type Page,
} from "@playwright/test";
import type { Conversation, Workspace } from "../../shared/types";

// Workspaces, their administration and channel management. Each test works
// in a workspace of its own, so they don't depend on each other or on the
// rest of the suite. A server administrator of their own does the work: the
// server limits requests per account, and the bootstrap administrator's
// budget goes to the rest of the suite.
const bootstrap = {
  email: "admin@example.test",
  password: "test-admin-password-omnichat",
};
const admin = {
  email: "dana@example.test",
  password: "test-only-dana-password",
  name: "Dana Brooks",
};
const sam = {
  email: "sam@example.test",
  password: "test-only-sam-password",
  name: "Sam Rivera",
};
const riley = {
  email: "riley@example.test",
  password: "test-only-riley-password",
  name: "Riley Stone",
};
type Account = typeof admin;

// The server limits sign-ins per account: sign each account in through the
// form once per run, then reuse its session.
const sessions = new Map<string, Cookie[]>();
test.beforeAll(async ({ playwright }, info) => {
  const baseURL = info.project.use.baseURL!;
  const api = await playwright.request.newContext({ baseURL });
  const headers = { Origin: new URL(baseURL).origin };
  expect(
    (await api.post("/api/auth/login", { headers, data: bootstrap })).ok(),
  ).toBe(true);
  const created = await api.post("/api/admin/users", {
    headers,
    data: { ...admin, role: "admin" },
  });
  expect([201, 409]).toContain(created.status());
  await api.dispose();
});
async function signIn(page: Page, account: Account = admin) {
  const session = sessions.get(account.email);
  if (session) {
    await page.context().addCookies(session);
    await page.goto("/");
  } else {
    await page.goto("/");
    await page.getByLabel("Email address").fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await expect(
    page.getByRole("button", { name: "Workspace menu" }),
  ).toBeVisible();
  if (!session) sessions.set(account.email, await page.context().cookies());
}
async function signInElsewhere(browser: Browser, account: Account) {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, account);
  return page;
}

const headers = (page: Page) => ({ Origin: new URL(page.url()).origin });
async function post<T>(page: Page, path: string, data: object) {
  const response = await page.request.post(path, {
    headers: headers(page),
    data,
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}
const createWorkspace = async (page: Page, name: string) =>
  (await post<{ workspace: Workspace }>(page, "/api/workspaces", { name }))
    .workspace;
const createChannel = async (
  page: Page,
  workspaceId: string,
  name: string,
  fields: object = {},
) =>
  (
    await post<{ conversation: Conversation }>(page, "/api/conversations", {
      workspaceId,
      name,
      ...fields,
    })
  ).conversation;
// Adds a person to a workspace, creating their account the first time.
async function addToWorkspace(
  page: Page,
  person: Account,
  workspaceId: string,
) {
  const created = await page.request.post("/api/admin/users", {
    headers: headers(page),
    data: { ...person, role: "member", workspaceIds: [workspaceId] },
  });
  if (created.status() === 201) return (await created.json()).user.id as string;
  expect(created.status()).toBe(409);
  const { member } = await post<{ member: { id: string } }>(
    page,
    `/api/workspaces/${workspaceId}/members`,
    { email: person.email, role: "member" },
  );
  return member.id;
}
const menuOf = (page: Page) => ({
  button: page.getByRole("button", { name: "Workspace menu" }),
  menu: page.getByRole("group", { name: "Workspace menu" }),
});

test("a second workspace keeps its own channels, and the workspace menu switches between them", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await signIn(page);
  const { button, menu } = menuOf(page);
  const link = (name: string) => page.getByRole("link", { name, exact: true });
  await expect(button).toContainText("The Common Room");
  await page
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await page.getByLabel("Channel name").fill("Commons Notes");
  // Channel names follow Slack's rules as people type them.
  await expect(page.getByLabel("Channel name")).toHaveValue("commons-notes");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "commons-notes", exact: true }),
  ).toBeVisible();

  // Server administrators create workspaces from the menu; each starts with
  // a #general channel.
  // Server administrators manage every workspace, whatever their role.
  await button.click();
  await expect(menu).toContainText("Your role: Member");
  await expect(
    menu.getByRole("button", { name: "Workspace administration" }),
  ).toBeVisible();
  await menu.getByRole("button", { name: "Create a workspace" }).click();
  await expect(page).toHaveURL(/\/new\/workspace$/);
  const create = page.getByRole("dialog", { name: "Create a workspace" });
  await create.getByLabel("Workspace name").fill("Design Studio");
  await create.getByLabel("Description").fill("Sketches and critiques.");
  await create.getByRole("button", { name: "Create workspace" }).click();
  await expect(
    page.getByRole("heading", { name: "general", exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/channels\/[0-9a-f-]{36}$/);
  await expect(button).toContainText("Design Studio");
  await expect(link("commons-notes")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}\/new\/channel$/);
  await page.getByLabel("Channel name").fill("sketches");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "sketches", exact: true }),
  ).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Studio palette ideas");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByTestId("message")).toContainText(
    "Studio palette ideas",
  );

  // The sidebar shows one workspace at a time.
  await button.click();
  await expect(
    menu.getByRole("button", { name: "Design Studio", exact: true }),
  ).toHaveAttribute("aria-current", "true");
  await page.screenshot({ path: info.outputPath("workspace-menu.png") });
  await menu
    .getByRole("button", { name: "The Common Room", exact: true })
    .click();
  await expect(button).toContainText("The Common Room");
  await expect(link("commons-notes")).toBeVisible();
  await expect(link("sketches")).toHaveCount(0);
  // Search covers the workspace in view.
  await page.getByRole("button", { name: "Search messages" }).click();
  await expect(page).toHaveURL(/\/w\/[0-9a-f-]{36}\/search$/);
  await page
    .getByRole("searchbox", { name: "Search messages" })
    .fill("palette");
  await expect(page.getByRole("dialog")).toContainText("No matching messages");
  await page.getByRole("button", { name: "Close dialog" }).click();

  // The workspace used last opens next time.
  await button.click();
  await menu
    .getByRole("button", { name: "Design Studio", exact: true })
    .click();
  await expect(link("sketches")).toBeVisible();
  await page.goto("/");
  await expect(link("sketches")).toBeVisible();
  await expect(button).toContainText("Design Studio");
  // Links from before workspaces mean the current one.
  await page.goto("/search?q=palette");
  await expect(
    page.getByRole("dialog").getByRole("button", { name: /Studio palette/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close dialog" }).click();
  await expect(link("sketches")).toBeVisible();

  // Server administration lists every workspace.
  await button.click();
  await menu.getByRole("button", { name: "Server administration" }).click();
  const server = page.getByRole("dialog", { name: "Server administration" });
  await server.getByRole("button", { name: "Workspaces", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/workspaces$/);
  const studio = server
    .getByRole("listitem")
    .filter({ hasText: "Design Studio" });
  // The badge, not the menu item of the same name.
  const automatic = (row: typeof studio) =>
    row.getByText("New accounts join", { exact: true });
  await expect(studio).toContainText("Your role: Primary owner");
  await expect(automatic(studio)).toHaveCount(0);
  await expect(
    automatic(
      server.getByRole("listitem").filter({ hasText: "The Common Room" }),
    ),
  ).toBeVisible();
  await studio
    .getByRole("button", { name: "Workspace options for Design Studio" })
    .click();
  await studio
    .getByRole("button", { name: "New accounts join this workspace" })
    .click();
  await expect(
    server.getByText("New accounts join Design Studio."),
  ).toBeVisible();
  await expect(automatic(studio)).toBeVisible();
  await studio
    .getByRole("button", { name: "Workspace options for Design Studio" })
    .click();
  await expect(
    studio.getByRole("button", { name: "New accounts join this workspace" }),
  ).toHaveAttribute("aria-pressed", "true");
  await studio
    .getByRole("button", { name: "New accounts join this workspace" })
    .click();
  await expect(automatic(studio)).toHaveCount(0);
  await server.getByRole("button", { name: "Close dialog" }).click();
  await expect(server).toBeHidden();

  // On a phone, the menu opens from the navigation drawer.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await button.click();
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath("workspace-menu-mobile.png") });
  expect(errors).toEqual([]);
});

test("workspace administration adds an account, changes roles and limits who creates channels", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const workspace = await createWorkspace(page, "Field Team");
  const { button, menu } = menuOf(page);
  await page.goto(`/w/${workspace.id}`);
  await button.click();
  await menu.getByRole("button", { name: "Workspace administration" }).click();
  await expect(page).toHaveURL(/\/admin\/members$/);
  const dialog = page.getByRole("dialog", { name: "Workspace administration" });
  await expect(dialog).toContainText("Field Team");
  const row = (name: string) =>
    dialog.getByRole("listitem").filter({ hasText: name });
  await expect(row(admin.name)).toContainText("Primary owner");

  // A new email creates an account with a name and an initial password.
  await dialog.getByRole("button", { name: "Add people" }).click();
  await dialog.getByLabel("Email").fill(riley.email);
  await expect(dialog.getByLabel("Role")).toHaveValue("member");
  await dialog.getByLabel("Full name").fill(riley.name);
  await dialog.getByLabel("Initial password").fill(riley.password);
  await dialog.getByRole("checkbox", { name: /general/ }).check();
  await dialog.getByRole("button", { name: "Add person" }).click();
  await expect(
    dialog.getByText("Account created and added to Field Team."),
  ).toBeVisible();
  const options = row(riley.name).getByRole("button", {
    name: `Member options for ${riley.name}`,
  });
  const badge = row(riley.name).locator(".admin-badge").first();
  await expect(badge).toHaveText("Member");
  for (const [action, label] of [
    ["Make admin", "Admin"],
    ["Make guest", "Guest"],
    ["Make member", "Member"],
  ]) {
    await options.click();
    await row(riley.name).getByRole("button", { name: action }).click();
    await expect(badge).toHaveText(label);
  }
  await expect(
    dialog.getByText(`${riley.name} is now a member.`),
  ).toBeVisible();

  // An existing account joins by email alone, and leaves again.
  const existing = await page.request.post("/api/admin/users", {
    headers: headers(page),
    data: { ...sam, role: "member", workspaceIds: [] },
  });
  expect([201, 409]).toContain(existing.status());
  await dialog.getByRole("button", { name: "Add people" }).click();
  await dialog.getByLabel("Email").fill(sam.email);
  await dialog.getByRole("button", { name: "Add person" }).click();
  await expect(
    dialog.getByText(`${sam.name} added to Field Team.`),
  ).toBeVisible();
  await row(sam.name)
    .getByRole("button", { name: `Member options for ${sam.name}` })
    .click();
  page.once("dialog", (confirm) => void confirm.accept());
  await row(sam.name)
    .getByRole("button", { name: "Remove from workspace" })
    .click();
  await expect(
    dialog.getByText(`${sam.name} removed from Field Team.`),
  ).toBeVisible();
  await expect(row(sam.name)).toHaveCount(0);

  // The new account signs in to its workspace.
  const other = await signInElsewhere(browser, riley);
  await other.goto(`/w/${workspace.id}`);
  await expect(
    other.getByRole("heading", { name: "general", exact: true }),
  ).toBeVisible();
  await expect(menuOf(other).button).toContainText("Field Team");
  const create = other.getByRole("button", {
    name: "Create channel",
    exact: true,
  });
  await expect(create).toBeVisible();
  // Owners choose who creates channels; everyone's sidebar follows.
  await dialog.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/settings$/);
  await dialog
    .getByLabel("Who can create channels")
    .selectOption("Only owners and admins");
  await dialog.getByLabel("Description").fill("Everyone on site visits.");
  await dialog.getByRole("button", { name: "Save settings" }).click();
  await expect(dialog.getByText("Settings saved.")).toBeVisible();
  await expect(create).toHaveCount(0);
  // Members don't administer the workspace, nor see other workspaces.
  for (const path of [
    `/w/${workspace.id}/admin/members`,
    `/w/${crypto.randomUUID()}`,
  ]) {
    await other.goto(path);
    await expect(other.getByText("This view isn't available")).toBeVisible();
  }
  // People leave a workspace from its menu; with none left, they're told.
  await other.goto(`/w/${workspace.id}`);
  const theirs = menuOf(other);
  await theirs.button.click();
  other.once("dialog", (confirm) => void confirm.accept());
  await theirs.menu.getByRole("button", { name: "Leave workspace" }).click();
  await expect(
    other.getByRole("heading", { name: "You're not in a workspace yet" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Members", exact: true }).click();
  await expect(row(admin.name)).toBeVisible();
  await expect(row(riley.name)).toHaveCount(0);
  await other.close();
});

test("channel settings rename the channel, set its topic and limit posting to channel managers", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const workspace = await createWorkspace(page, "Launch Crew");
  const samId = await addToWorkspace(page, sam, workspace.id);
  const room = await createChannel(page, workspace.id, "status-updates", {
    memberIds: [samId],
  });
  await post(page, `/api/conversations/${room.id}/messages`, {
    markdown: "Standup notes go here",
  });
  await page.goto(`/channels/${room.id}`);
  await page.getByRole("button", { name: "Channel settings" }).click();
  await expect(page).toHaveURL(new RegExp(`/channels/${room.id}/settings$`));
  const settings = page.getByRole("dialog", { name: "Channel settings" });
  const name = settings.getByRole("textbox", { name: "Channel name" });
  await name.fill("Launch Updates!");
  await expect(name).toHaveValue("launch-updates");
  await settings.getByRole("button", { name: "Save name" }).click();
  await expect(settings.getByText("Channel renamed.")).toBeVisible();
  await expect(settings).toContainText("#launch-updates");
  await settings
    .getByRole("textbox", { name: "Topic" })
    .fill("Ship it on Friday");
  await settings
    .getByRole("button", { name: "Save topic and description" })
    .click();
  await expect(settings.getByText("Channel details saved.")).toBeVisible();
  await settings
    .getByRole("radio", { name: "Only channel managers, owners and admins" })
    .check();
  await settings.getByRole("button", { name: "Save posting" }).click();
  await expect(settings.getByText("Posting permissions saved.")).toBeVisible();
  await settings.getByRole("button", { name: "Close dialog" }).click();
  await expect(
    page.getByRole("heading", { name: "launch-updates", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".chat-header .topic")).toHaveText(
    "Ship it on Friday",
  );
  // Owners and admins still post.
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeVisible();

  // Others reply in threads only.
  const other = await signInElsewhere(browser, sam);
  await other.goto(`/channels/${room.id}`);
  await expect(
    other.getByText(
      "Only channel managers, owners and admins can post in #launch-updates. You can still reply in threads.",
    ),
  ).toBeVisible();
  await expect(
    other.getByRole("main").getByRole("textbox", { name: "Message" }),
  ).toHaveCount(0);
  const message = other
    .getByTestId("message")
    .filter({ hasText: "Standup notes" });
  await message.hover();
  await message.getByRole("button", { name: "Open thread" }).click();
  const thread = other.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  await expect(
    thread.getByRole("checkbox", { name: "Also send to #launch-updates" }),
  ).toBeDisabled();
  const reply = thread.getByRole("textbox", { name: "Message", exact: true });
  await reply.fill("Done with mine");
  await reply.press("Control+Enter");
  await expect(thread.getByRole("log")).toContainText("Done with mine");
  // Sam isn't a channel manager: settings only show what he may change.
  await other.goto(`/channels/${room.id}/settings`);
  const own = other.getByRole("dialog", { name: "Channel settings" });
  await expect(
    own.getByRole("button", { name: "Save topic and description" }),
  ).toBeVisible();
  await expect(own.getByRole("button", { name: "Save name" })).toHaveCount(0);
  await expect(own.getByRole("button", { name: "Save posting" })).toHaveCount(
    0,
  );
  await expect(own.getByRole("button", { name: "Delete channel" })).toHaveCount(
    0,
  );
  await other.close();
});

test("archived channels are read-only until someone unarchives them", async ({
  page,
}, info) => {
  await signIn(page);
  const workspace = await createWorkspace(page, "Archive Room");
  const room = await createChannel(page, workspace.id, "retro-notes");
  await post(page, `/api/conversations/${room.id}/messages`, {
    markdown: "What went well",
  });
  await page.goto(`/channels/${room.id}/settings`);
  const settings = page.getByRole("dialog", { name: "Channel settings" });
  page.once("dialog", (confirm) => void confirm.accept());
  await settings.getByRole("button", { name: "Archive channel" }).click();
  await expect(settings.getByText("Channel archived.")).toBeVisible();
  await expect(
    settings.getByRole("button", { name: "Unarchive channel" }),
  ).toBeVisible();
  await expect(
    settings.getByRole("textbox", { name: "Channel name" }),
  ).toHaveCount(0);
  await settings.getByRole("button", { name: "Close dialog" }).click();

  // No composer, reactions, pins, edits or deletions.
  await expect(
    page.getByText(
      /This channel was archived on .+\. Its history is read-only\./,
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".chat-header .title-badge")).toHaveText(
    "Archived",
  );
  const message = page
    .getByTestId("message")
    .filter({ hasText: "What went well" });
  await message.hover();
  await expect(
    message.getByRole("button", { name: "Open thread" }),
  ).toBeVisible();
  for (const action of [
    "Add reaction",
    "Pin message",
    "Edit message",
    "Delete message",
  ])
    await expect(message.getByRole("button", { name: action })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("archived.png") });
  // The sidebar keeps it while it's open; the browser shows it on request.
  await expect(
    page.getByRole("link", { name: "retro-notes", exact: true }),
  ).toHaveAttribute("aria-description", "Archived");
  await page.getByRole("button", { name: "Browse channels" }).click();
  const browse = page.getByRole("dialog", { name: "Browse channels" });
  const row = browse.getByRole("button", { name: "#retro-notes", exact: true });
  await expect(
    browse.getByRole("button", { name: "#general", exact: true }),
  ).toBeVisible();
  await expect(row).toHaveCount(0);
  await browse
    .getByRole("checkbox", { name: "Show archived channels" })
    .check();
  await expect(row).toBeVisible();
  await browse.getByRole("button", { name: "Close dialog" }).click();

  await page.getByRole("button", { name: "Unarchive channel" }).click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".chat-header .title-badge")).toHaveCount(0);
  await message.hover();
  await expect(
    message.getByRole("button", { name: "Add reaction" }),
  ).toBeVisible();
});

test("the channel browser finds channels to join and leave", async ({
  page,
  browser,
}, info) => {
  await signIn(page);
  const workspace = await createWorkspace(page, "Garden Club");
  await addToWorkspace(page, sam, workspace.id);
  await createChannel(page, workspace.id, "seed-swap", {
    topic: "Trade seeds every Saturday",
  });
  const other = await signInElsewhere(browser, sam);
  await other.goto(`/w/${workspace.id}/browse`);
  const browse = other.getByRole("dialog", { name: "Browse channels" });
  await expect(browse).toContainText("Garden Club");
  await browse
    .getByRole("searchbox", { name: "Search channels" })
    .fill("seeds");
  const row = browse.getByRole("listitem").filter({ hasText: "seed-swap" });
  await expect(browse.getByRole("listitem")).toHaveCount(1);
  await expect(row).toContainText("Trade seeds every Saturday");
  await expect(row).toContainText("1 member");
  await other.screenshot({ path: info.outputPath("channel-browser.png") });
  const sidebar = other.getByRole("link", { name: "seed-swap", exact: true });
  await row.getByRole("button", { name: "Join #seed-swap" }).click();
  await expect(row).toContainText("Joined");
  await expect(row).toContainText("2 members");
  await expect(sidebar).toBeVisible();
  await row.getByRole("button", { name: "Leave #seed-swap" }).click();
  await expect(
    row.getByRole("button", { name: "Join #seed-swap" }),
  ).toBeVisible();
  await expect(sidebar).toHaveCount(0);
  // Selecting a channel opens it, as a preview until joined.
  await row.getByRole("button", { name: "#seed-swap", exact: true }).click();
  await expect(other.getByText("You're previewing #seed-swap")).toBeVisible();
  await expect(sidebar).toHaveAttribute("aria-description", "Preview");
  await other.close();
});

test("channel members: add and remove people, and choose channel managers", async ({
  page,
  browser,
}, info) => {
  await signIn(page);
  const workspace = await createWorkspace(page, "Crew Deck");
  await addToWorkspace(page, sam, workspace.id);
  const room = await createChannel(page, workspace.id, "deck-crew");
  await page.goto(`/channels/${room.id}`);
  await page.getByRole("button", { name: "Add people" }).click();
  await expect(page).toHaveURL(new RegExp(`/channels/${room.id}/members$`));
  const dialog = page.getByRole("dialog", { name: "Channel members" });
  await dialog.getByRole("checkbox", { name: new RegExp(sam.name) }).check();
  await dialog.getByRole("button", { name: "Add to channel" }).click();
  await expect(
    dialog.getByText(`${sam.name} added to #deck-crew.`),
  ).toBeVisible();
  const row = dialog.getByRole("listitem").filter({ hasText: sam.name });
  await expect(
    dialog.getByRole("listitem").filter({ hasText: admin.name }),
  ).toContainText("Channel manager");
  const options = row.getByRole("button", {
    name: `Member options for ${sam.name}`,
  });
  await options.click();
  await row.getByRole("button", { name: "Make channel manager" }).click();
  await expect(row).toContainText("Channel manager");
  await page.screenshot({ path: info.outputPath("channel-members.png") });

  // A channel manager manages the channel's settings.
  const other = await signInElsewhere(browser, sam);
  await other.goto(`/channels/${room.id}/settings`);
  const rename = other
    .getByRole("dialog", { name: "Channel settings" })
    .getByRole("button", { name: "Save name" });
  await expect(rename).toBeVisible();
  await options.click();
  await row.getByRole("button", { name: "Remove channel manager" }).click();
  await expect(row).not.toContainText("Channel manager");
  await expect(rename).toHaveCount(0);

  await options.click();
  page.once("dialog", (confirm) => void confirm.accept());
  await row.getByRole("button", { name: "Remove from channel" }).click();
  await expect(
    dialog.getByText(`${sam.name} removed from #deck-crew.`),
  ).toBeVisible();
  await expect(row).toHaveCount(0);
  await other.close();
});

test("deleting a channel or a workspace asks for its name first", async ({
  page,
}) => {
  await signIn(page);
  const workspace = await createWorkspace(page, "Cleanup Crew");
  const temporary = await createChannel(page, workspace.id, "temp-room");
  await createChannel(page, workspace.id, "old-room");
  await page.goto(`/channels/${temporary.id}/settings`);
  const settings = page.getByRole("dialog", { name: "Channel settings" });
  await settings.getByRole("button", { name: "Delete channel" }).click();
  const confirm = settings.getByRole("button", { name: "Delete channel" });
  await expect(confirm).toBeDisabled();
  await settings
    .getByLabel("Type the channel name to confirm")
    .fill("temp-room");
  await confirm.click();
  await expect(settings).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "general", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "temp-room", exact: true }),
  ).toHaveCount(0);
  expect(
    (await page.request.get(`/api/conversations/${temporary.id}`)).status(),
  ).toBe(404);

  // Owners and admins also delete channels in workspace administration.
  const { button, menu } = menuOf(page);
  await button.click();
  await menu.getByRole("button", { name: "Workspace administration" }).click();
  const dialog = page.getByRole("dialog", { name: "Workspace administration" });
  await dialog.getByRole("button", { name: "Channels", exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/channels$/);
  const row = dialog.getByRole("listitem").filter({ hasText: "old-room" });
  await row
    .getByRole("button", { name: "Channel options for old-room" })
    .click();
  await row.getByRole("button", { name: "Delete…" }).click();
  await dialog.getByLabel("Type the channel name to confirm").fill("old-room");
  await dialog.getByRole("button", { name: "Delete channel" }).click();
  await expect(dialog.getByText("#old-room deleted.")).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(
    dialog.getByRole("listitem").filter({ hasText: "general" }),
  ).toContainText("Default");

  // The primary owner deletes the whole workspace.
  await dialog.getByRole("button", { name: "Settings", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete workspace" }).click();
  await dialog
    .getByLabel("Type the workspace name to confirm")
    .fill("Cleanup Crew");
  await dialog.getByRole("button", { name: "Delete workspace" }).click();
  await expect(dialog).toBeHidden();
  await expect(button).not.toContainText("Cleanup Crew");
  await button.click();
  await expect(
    menu.getByRole("button", { name: "Cleanup Crew", exact: true }),
  ).toHaveCount(0);
});

test("guests see only the channels they're added to and can't browse or create channels", async ({
  page,
  browser,
}) => {
  const gale = {
    email: "gale@example.test",
    password: "test-only-gale-password",
    name: "Gale Moss",
  };
  await signIn(page);
  const workspace = await createWorkspace(page, "Guest House");
  const project = await createChannel(page, workspace.id, "client-project", {
    private: true,
  });
  await createChannel(page, workspace.id, "lobby");
  // An owner adds the guest, with an account, to one private channel.
  await post(page, `/api/workspaces/${workspace.id}/members`, {
    ...gale,
    role: "guest",
    channelIds: [project.id],
  });

  const guest = await signInElsewhere(browser, gale);
  const link = (name: string) => guest.getByRole("link", { name, exact: true });
  await expect(link("client-project")).toBeVisible();
  for (const hidden of ["general", "lobby"])
    await expect(link(hidden)).toHaveCount(0);
  await expect(
    guest.getByRole("button", { name: "Create channel", exact: true }),
  ).toHaveCount(0);
  await expect(
    guest.getByRole("button", { name: "Browse channels" }),
  ).toHaveCount(0);
  const { button, menu } = menuOf(guest);
  await button.click();
  await expect(menu).toContainText("Your role: Guest");
  await expect(
    menu.getByRole("button", { name: "Browse channels" }),
  ).toHaveCount(0);
  await expect(
    menu.getByRole("button", { name: "Workspace administration" }),
  ).toHaveCount(0);
  await guest.keyboard.press("Escape");
  // A link to the channel browser or a public channel isn't available.
  await guest.goto(`/w/${workspace.id}/browse`);
  await expect(
    guest.getByRole("heading", { name: "This view isn't available" }),
  ).toBeVisible();
  // People outside the guest's channels aren't in the directory.
  const people = (await (await guest.request.get("/api/users")).json())
    .users as { name: string }[];
  expect(people.map((person) => person.name).sort()).toEqual(
    [admin.name, gale.name].sort(),
  );
  await guest.context().close();
});
