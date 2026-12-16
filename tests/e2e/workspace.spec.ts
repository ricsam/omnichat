import { test, expect, type Cookie, type Page } from "@playwright/test";
const admin = {
  email: "admin@example.test",
  password: "test-admin-password-omnichat",
};
const member = {
  email: "jamie@example.test",
  password: "test-member-password-omnichat",
};
// The server allows ten sign-ins per account in five minutes, fewer than this
// file's tests need: sign each account in through the form once per run, then
// reuse its session.
const sessions = new Map<string, Cookie[]>();
async function login(page: Page, account = admin) {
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
    page.getByRole("button", { name: "Create channel", exact: true }),
  ).toBeVisible();
  if (!session) sessions.set(account.email, await page.context().cookies());
}

test("real browser collaboration, Markdown, files, administration and mobile", async ({
  page,
  browser,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Welcome back" }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("login.png"), fullPage: true });
  await login(page);
  // Server administrators add accounts in Server administration, from the
  // workspace menu. New accounts join the workspace new accounts join.
  await page.getByRole("button", { name: "Workspace menu" }).click();
  await page.getByRole("button", { name: "Server administration" }).click();
  await expect(page).toHaveURL(/\/admin\/people$/);
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByLabel("Full name").fill("Jamie Chen");
  await page.getByLabel("Email", { exact: true }).fill(member.email);
  await page.getByLabel("Password", { exact: true }).fill(member.password);
  await page.getByRole("button", { name: "Save account" }).click();
  await expect(page.getByText("Account saved.")).toBeVisible();
  await expect(
    page.locator(".person-row").filter({ hasText: "Jamie Chen" }),
  ).toContainText("The Common Room (Member)");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await page.getByLabel("Channel name").fill("general");
  await page
    .getByLabel("Description")
    .fill(
      "The team's living room. Updates, ideas, and a little everyday magic.",
    );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "general", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Welcome to our new home, team!");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page.getByTestId("message").filter({ hasText: "Welcome to our new home" }),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "Switch to Markdown mode" }).click();
  await page
    .getByRole("textbox", { name: "Message Markdown source" })
    .fill(
      "A space for **big ideas** and small wins.\n\n- Share what you're working on\n- Ask a question\n- Celebrate a teammate",
    );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page
      .getByTestId("message")
      .locator("strong")
      .filter({ hasText: "big ideas" }),
  ).toBeVisible();
  const memberContext = await browser.newContext();
  const other = await memberContext.newPage();
  await login(other, member);
  // Members open the same workspace menu, without administration.
  await other.getByRole("button", { name: "Workspace menu" }).click();
  const menu = other.getByRole("group", { name: "Workspace menu" });
  await expect(
    menu.getByRole("button", { name: "Browse channels" }),
  ).toBeVisible();
  await expect(menu).toContainText("Your role: Member");
  await expect(
    menu.getByRole("button", { name: "Workspace administration" }),
  ).toHaveCount(0);
  await expect(
    menu.getByRole("button", { name: "Server administration" }),
  ).toHaveCount(0);
  await other.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await other
    .getByRole("button", { name: "Join channel", exact: true })
    .click();
  await expect(
    other.getByTestId("message").filter({ hasText: "Welcome to our new home" }),
  ).toBeVisible();
  await other
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Love this! A fresh space to build something great together.");
  await other.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page.getByTestId("message").filter({ hasText: "Love this!" }),
  ).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: "welcome-guide.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Welcome to Omnichat\nYour own workspace."),
  });
  await expect(page.getByLabel("Pending attachments")).toContainText(
    "welcome-guide.md",
  );
  await page
    .getByRole("textbox", { name: "Message Markdown source" })
    .fill("Here's a quick getting-started guide.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const file = other
    .getByTestId("message")
    .getByRole("link", { name: /welcome-guide.md/ });
  await expect(file).toBeVisible();
  const response = await other.request.get((await file.getAttribute("href"))!);
  expect(response.ok()).toBe(true);
  expect(await response.text()).toContain("Your own workspace.");
  expect(response.headers()["content-disposition"]).toContain("attachment");
  // The download and the preview use separate authorized URLs. The detail
  // pane reflects live changes, and never shows the last channel's files.
  await page.locator('input[type="file"]').setInputFiles({
    name: "launch.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(page.getByLabel("Pending attachments")).toContainText(
    "launch.png",
  );
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const preview = other
    .getByTestId("message")
    .getByRole("link", { name: /launch.png/ });
  await expect(preview.locator("img")).toHaveAttribute("src", /\/preview$/);
  await expect
    .poll(() =>
      preview
        .locator("img")
        .evaluate((node: HTMLImageElement) => node.naturalWidth),
    )
    .toBeGreaterThan(0);
  const detail = other.getByRole("complementary", { name: "Channel details" });
  await expect(detail.getByRole("link", { name: /launch.png/ })).toBeVisible();
  await other.getByRole("button", { name: "Close details" }).click();
  await expect(detail).toBeHidden();
  await other.getByRole("button", { name: "Channel details" }).click();
  await expect(detail).toBeVisible();
  const original = page
    .getByTestId("message")
    .filter({ hasText: "Welcome to our new home, team!" });
  // Hovering shows a message's actions. Previews still loading can move the
  // timeline under the pointer, so hover again until the click lands.
  await expect(async () => {
    await original.hover();
    await original
      .getByRole("button", { name: "Edit message", exact: true })
      .click({ timeout: 1_000 });
  }).toPass();
  await original
    .getByLabel("Edit message Markdown")
    .fill("Welcome to our new home, everyone!");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(
    other
      .getByTestId("message")
      .filter({ hasText: "Welcome to our new home, everyone!" }),
  ).toBeVisible();
  // Unsupported source remains exact instead of being silently normalized by Lexical.
  const table = "| A | B |\n| - | - |\n| one | two |";
  await page.getByLabel("Message Markdown source").fill(table);
  await page.getByRole("button", { name: "Switch to visual editor" }).click();
  await expect(page.getByLabel("Message Markdown source")).toHaveValue(table);
  await expect(page.getByRole("alert")).toContainText(
    "cannot be preserved exactly",
  );
  await page.getByLabel("Message Markdown source").fill("");
  await page.getByRole("button", { name: "Switch to visual editor" }).click();
  await page.screenshot({
    path: info.outputPath("workspace-desktop.png"),
    fullPage: true,
  });
  await expect(
    page.getByRole("button", { name: "Huddle", exact: true }),
  ).toBeDisabled();
  // Start a private direct conversation; the invited member receives it in real time.
  await page
    .getByRole("button", { name: "New direct message", exact: true })
    .click();
  const picker = page.getByRole("dialog", { name: "Start a conversation" });
  const findPerson = picker.getByRole("searchbox", { name: "Search people" });
  await expect(findPerson).toBeFocused();
  await findPerson.fill("nobody here");
  await expect(picker.getByRole("checkbox")).toHaveCount(0);
  await expect(picker.getByRole("status")).toHaveText(
    "No one matches “nobody here”.",
  );
  // Escape clears the search before it closes the dialog.
  await findPerson.press("Escape");
  await expect(findPerson).toHaveValue("");
  // Jamie, and you first for a note to yourself.
  await expect(picker.getByRole("checkbox")).toHaveCount(2);
  await expect(picker.getByRole("checkbox").first()).toHaveAccessibleName(
    /Alex Morgan \(you\)/,
  );
  // Enter picks the best match instead of submitting.
  await findPerson.fill("CHEN");
  await findPerson.press("Enter");
  await expect(findPerson).toHaveValue("");
  await expect(
    picker.getByRole("checkbox", { name: /Jamie Chen/ }),
  ).toBeChecked();
  await expect(
    picker.getByRole("list", { name: "Selected people" }),
  ).toContainText("Jamie Chen");
  await page
    .getByRole("button", { name: "Start conversation", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Jamie Chen", exact: true, level: 1 }),
  ).toBeVisible();
  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("A private hello, just between us.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await other.getByRole("link", { name: "Alex Morgan", exact: true }).click();
  await expect(
    other.getByText("A private hello, just between us."),
  ).toBeVisible();
  await expect(other).toHaveURL(/\/dm\/[0-9a-f-]{36}$/);
  const dmURL = other.url();
  await other.reload();
  await expect(
    other.getByText("A private hello, just between us."),
  ).toBeVisible();
  await other.getByRole("link", { name: "general", exact: true }).click();
  await expect(other).toHaveURL(/\/channels\/[0-9a-f-]{36}$/);
  const generalURL = other.url();
  await other.reload();
  await expect(
    other.getByRole("heading", { name: "general", exact: true }),
  ).toBeVisible();
  await other.goBack();
  await expect(other).toHaveURL(dmURL);
  await other.goForward();
  await expect(other).toHaveURL(generalURL);
  await other.goBack();
  await expect(
    other.getByText("A private hello, just between us."),
  ).toBeVisible();
  await other.getByRole("button", { name: "Conversation details" }).click();
  await expect(
    other.getByText("No files in the loaded messages."),
  ).toBeVisible();
  await expect(other.getByRole("link", { name: /launch.png/ })).toHaveCount(0);
  // User suspension closes the member's event stream and revokes their session.
  await page.getByRole("button", { name: "Workspace menu" }).click();
  await page.getByRole("button", { name: "Server administration" }).click();
  const person = page.locator(".person-row").filter({ hasText: "Jamie Chen" });
  const options = person.getByRole("button", {
    name: "Account options for Jamie Chen",
  });
  await options.click();
  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("Jamie Chen");
    void dialog.accept();
  });
  await person.getByRole("button", { name: "Suspend", exact: true }).click();
  await expect(person).toContainText("Suspended");
  await expect
    .poll(async () => (await other.request.get("/api/me")).status())
    .toBe(401);
  await options.click();
  await person.getByRole("button", { name: "Reactivate" }).click();
  await expect(person).toContainText("Member");
  // Provider configuration is secret-redacted and disabled until tested.
  await page
    .getByRole("button", { name: "Authentication", exact: true })
    .click();
  await expect(page).toHaveURL(/\/admin\/authentication$/);
  await page.reload();
  await page.getByRole("button", { name: "Add provider" }).click();
  await page.getByLabel("Display name").fill("Company SSO");
  await page.getByLabel("Issuer URL").fill("https://identity.example.test");
  await page.getByLabel("Client ID", { exact: true }).fill("omnichat");
  await page
    .getByLabel("Client secret", { exact: false })
    .fill("test-only-not-a-real-provider-secret");
  await page.getByRole("button", { name: "Save provider" }).click();
  await expect(page.locator(".provider-card")).toContainText("Disabled");
  await expect(
    page
      .locator(".provider-card")
      .getByRole("button", { name: "Enable", exact: true }),
  ).toBeDisabled();
  await expect(page.locator(".provider-card code")).toContainText(
    "/api/auth/oidc/",
  );
  const providers = await page.request.get("/api/admin/oidc");
  expect(await providers.text()).not.toContain(
    "test-only-not-a-real-provider-secret",
  );
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("link", { name: "general", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "general", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: info.outputPath("workspace-mobile.png"),
    fullPage: true,
  });
  await memberContext.close();
  expect(errors).toEqual([]);
});

test("appearance is a personal setting, survives reload and follows the system", async ({
  page,
}) => {
  const root = page.locator("html");
  await page.emulateMedia({ colorScheme: "dark" });
  await login(page);
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("radio", { name: "System" })).toHaveCount(0);
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await settings.click();
  const modal = page.getByRole("dialog", { name: "Settings" });
  await expect(modal.getByRole("radio", { name: "System" })).toBeChecked();
  await modal.getByText("Light", { exact: true }).click();
  await expect(root).toHaveAttribute("data-theme", "light");
  await modal.getByRole("button", { name: "Portrait 4" }).click();
  await expect(
    modal.getByRole("button", { name: "Portrait 4" }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(modal).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  await expect(root).toHaveAttribute("data-theme", "light");
  await expect(settings.locator("img")).toHaveAttribute(
    "src",
    "/avatars/portrait-4.svg",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("radio", { name: "Light" })).toHaveCount(0);
  await settings.click();
  await modal.getByText("Dark", { exact: true }).click();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root).toHaveAttribute("data-theme", "dark");
  await modal.getByText("System", { exact: true }).click();
  await expect(root).toHaveAttribute("data-theme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(root).toHaveAttribute("data-theme", "dark");
  await modal.getByRole("button", { name: "Use initials" }).click();
  await expect(
    modal.getByRole("button", { name: "Use initials" }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(modal).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press("/");
  const search = page.getByRole("textbox", { name: "Find a conversation" });
  await expect(search).toBeFocused();
  await search.fill("no-such-channel");
  await expect(page.getByText("No conversations found")).toBeVisible();
  await page.getByRole("button", { name: "Clear filter" }).first().click();
  await expect(search).toHaveValue("");
});

test("the send hint opens Keyboard and both editors honor the saved shortcut", async ({
  page,
}) => {
  await login(page);
  await createChannel(page, "keyboard");
  const rich = page.getByRole("textbox", { name: "Message", exact: true });
  await rich.fill("A draft");
  await rich.press("Enter");
  await expect(page.getByTestId("message")).toHaveCount(0);
  await rich.press("Control+Enter");
  await expect(page.getByTestId("message")).toHaveCount(1);
  await rich.fill("Still editing");
  await page.getByRole("button", { name: "⌘ / Ctrl + Enter to send" }).click();
  const keyboard = page.getByRole("group", { name: "Keyboard" });
  await expect(page).toHaveURL(/\/settings\/keyboard$/);
  await expect(
    keyboard.getByRole("radio", { name: "⌘ / Ctrl + Enter" }),
  ).toBeFocused();
  await keyboard.getByText("Enter", { exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Enter to send", exact: true }),
  ).toBeVisible();
  await rich.press("Shift+Enter");
  await expect(page.getByTestId("message")).toHaveCount(1);
  await rich.press("Enter");
  await expect(page.getByTestId("message").last()).toContainText(
    "Still editing",
  );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Enter to send", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Switch to Markdown mode" })
    .press("Enter");
  const raw = page.getByLabel("Message Markdown source");
  await raw.fill("Raw line");
  await raw.press("Shift+Enter");
  await expect(raw).toHaveValue("Raw line\n");
  await raw.press("Enter");
  await expect(page.getByTestId("message").last()).toContainText("Raw line");
});

test("pasted and dropped images and files attach to the message", async ({
  page,
  context,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await createChannel(page, "screenshots");
  const rich = page.getByRole("textbox", { name: "Message", exact: true });
  const pending = page.getByLabel("Pending attachments");
  const pasted = /Pasted image \d{4}-\d{2}-\d{2} at \d{2}\.\d{2}\.\d{2}\.png/;
  // A screenshot on the system clipboard attaches instead of pasting.
  await page.evaluate(async () => {
    const png = atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    );
    const pixel = new Blob([Uint8Array.from(png, (c) => c.charCodeAt(0))], {
      type: "image/png",
    });
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": pixel }),
    ]);
  });
  await rich.click();
  await rich.press("ControlOrMeta+V");
  await expect(pending).toContainText(pasted);
  await expect(rich).toHaveText("");
  // Copied text still pastes as text.
  await page.evaluate(() => navigator.clipboard.writeText("Fresh from QA"));
  await rich.press("ControlOrMeta+V");
  await expect(rich).toHaveText("Fresh from QA");
  // A file dropped on the editor attaches too.
  const drag = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(
      new File(["# Checklist"], "checklist.md", { type: "text/markdown" }),
    );
    return data;
  });
  await rich.dispatchEvent("dragover", { dataTransfer: drag });
  await expect(page.locator(".composer")).toHaveClass(/composer-dropping/);
  await rich.dispatchEvent("drop", { dataTransfer: drag });
  await expect(page.locator(".composer")).not.toHaveClass(/composer-dropping/);
  await expect(pending).toContainText("checklist.md");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const sent = page.getByTestId("message").last();
  await expect(sent).toContainText("Fresh from QA");
  await expect(sent.getByRole("link", { name: /checklist\.md/ })).toBeVisible();
  await expect(
    sent.getByRole("link", { name: pasted }).locator("img"),
  ).toHaveAttribute("src", /\/preview$/);
  // The Markdown editor takes pasted files as well.
  await page.getByRole("button", { name: "Switch to Markdown mode" }).click();
  const raw = page.getByLabel("Message Markdown source");
  await page.evaluate(async () => {
    const text = new Blob(["col\n1"], { type: "text/plain" });
    const file = new File([text], "export.csv", { type: "text/csv" });
    const data = new DataTransfer();
    data.items.add(file);
    document.querySelector("textarea.composer-raw")!.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(pending).toContainText("export.csv");
  await expect(raw).toHaveValue("");
  expect(errors).toEqual([]);
});

test("threads and details open beside the conversation, resizable and without blocking it", async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 1280, height: 760 });
  await login(page);
  await createChannel(page, "side-by-side");
  const headers = { Origin: new URL(page.url()).origin };
  const roomId = page.url().match(/\/channels\/([0-9a-f-]{36})/)![1];
  const post = async (data: object) =>
    (
      await (
        await page.request.post(`/api/conversations/${roomId}/messages`, {
          headers,
          data,
        })
      ).json()
    ).message;
  const root = await post({ markdown: "Which launch date works?" });
  await post({ markdown: "Tuesday", replyToId: root.id, threadOnly: true });
  const conversation = page.getByRole("main");
  const message = conversation
    .getByTestId("message")
    .filter({ hasText: "Which launch date" });
  const details = page.getByRole("complementary", { name: "Channel details" });
  const thread = page.getByRole("complementary", { name: "Thread" });
  const reply = thread.getByRole("textbox", { name: "Message", exact: true });
  // Wide screens show a channel's details beside it; a thread takes its place.
  await expect(details).toBeVisible();
  await message.hover();
  const open = message.getByRole("button", { name: "Open thread" });
  await open.click();
  await expect(thread).toContainText("Tuesday");
  await expect(details).toHaveCount(0);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  // Opening a thread is for replying: its reply box takes the focus.
  await expect(reply).toBeFocused();
  // The conversation beside it stays usable.
  const composer = conversation.getByRole("textbox", {
    name: "Message",
    exact: true,
  });
  await composer.click();
  await page.keyboard.type("Side by side");
  await expect(composer).toHaveText("Side by side");
  await composer.press("ControlOrMeta+Enter");
  await expect(conversation.getByTestId("message").last()).toContainText(
    "Side by side",
  );
  await expect(thread).toBeVisible();
  const box = async () => (await thread.boundingBox())!;
  const before = await box();
  expect(Math.round(before.x + before.width)).toBe(1280);
  expect(Math.round(before.width)).toBe(440);
  // Drag its edge to resize it.
  const handle = thread.getByRole("separator", {
    name: "Resize thread panel",
  });
  const grip = (await handle.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 300);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 - 120, grip.y + 320, {
    steps: 6,
  });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await box()).width)).toBe(560);
  await expect(handle).toHaveAttribute("aria-valuenow", "560");
  // The arrow keys resize it too, within what leaves the conversation room.
  await handle.focus();
  await handle.press("ArrowRight");
  await expect.poll(async () => Math.round((await box()).width)).toBe(536);
  await handle.press("End");
  await expect
    .poll(async () => Math.round((await box()).width))
    .toBe(1280 - 264 - 420);
  await handle.press("Home");
  await expect.poll(async () => Math.round((await box()).width)).toBe(300);
  await handle.press("Shift+ArrowLeft");
  await expect.poll(async () => Math.round((await box()).width)).toBe(396);
  await page.screenshot({ path: info.outputPath("thread-panel.png") });
  // Each panel remembers its own width.
  await page.reload();
  await expect(thread).toContainText("Tuesday");
  await expect.poll(async () => Math.round((await box()).width)).toBe(396);
  await handle.dblclick();
  await expect.poll(async () => Math.round((await box()).width)).toBe(440);
  await handle.press("Escape");
  await expect(thread).toHaveCount(0);
  // Escape closes the thread and hands the focus back to what opened it.
  await message.hover();
  await open.click();
  await expect(reply).toBeFocused();
  await reply.press("Escape");
  await expect(thread).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(details).toBeVisible();
  expect(Math.round((await details.boundingBox())!.width)).toBe(300);
  // On a phone, a thread is a sheet over the conversation.
  await page.setViewportSize({ width: 390, height: 844 });
  await message.getByRole("button", { name: "1 reply" }).click();
  const sheet = page.getByRole("dialog", { name: "Thread" });
  await expect(sheet).toContainText("Tuesday");
  expect((await sheet.boundingBox())!.width).toBe(390);
  await expect(sheet.getByRole("separator")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Close thread" }).click();
  await expect(sheet).toHaveCount(0);
  expect(errors).toEqual([]);
});

async function createChannel(page: Page, name: string) {
  await page
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await page.getByLabel("Channel name").fill(name);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

test("emoji at the caret, live reactions, quotes, and incoming-only chimes", async ({
  page,
  browser,
}, info) => {
  await page.addInitScript(() => {
    // Measure the scheduled audio, not the wall time spent in the test.
    const { start, stop } = OscillatorNode.prototype;
    OscillatorNode.prototype.start = function (time = 0) {
      performance.mark(`tone:${this.frequency.value}`, {
        startTime: time * 1000,
      });
      start.call(this, time);
    };
    OscillatorNode.prototype.stop = function (time = 0) {
      performance.mark("tone-end", { startTime: time * 1000 });
      stop.call(this, time);
    };
  });
  const durationMs = (firstNote: string) =>
    page.evaluate(
      (note) => performance.measure("chime", note, "tone-end").duration,
      firstNote,
    );
  const tones = () =>
    page.evaluate(() =>
      performance
        .getEntriesByType("mark")
        .filter((entry) => entry.name.startsWith("tone:"))
        .map((e) => e.name),
    );
  await login(page);
  await createChannel(page, "launch");
  const rich = page.getByRole("textbox", { name: "Message", exact: true });
  await rich.click();
  await page.keyboard.type("Ship  today?");
  await rich.press("Home");
  for (let i = 0; i < 5; i++) await rich.press("ArrowRight");
  await page.getByRole("button", { name: "Insert emoji" }).click();
  await page.getByRole("searchbox", { name: "Search emoji" }).fill("rocket");
  await page.getByRole("button", { name: "🚀 rocket", exact: true }).click();
  await expect(rich).toHaveText("Ship 🚀 today?");
  await rich.press("Meta+Enter");
  const parent = page.getByTestId("message").first();
  await expect(parent).toContainText("Ship 🚀 today?");
  const guest = {
    email: "taylor@example.test",
    password: "test-only-member-password",
  };
  const created = await page.request.post("/api/admin/users", {
    headers: { Origin: new URL(page.url()).origin },
    data: { ...guest, name: "Taylor Park", role: "member" },
  });
  expect(created.status()).toBe(201);
  const other = await browser.newPage();
  await login(other, guest);
  // Channels people haven't joined are in the channel browser.
  await other.getByRole("button", { name: "Browse channels" }).click();
  await other.getByRole("button", { name: "#launch", exact: true }).click();
  await other
    .getByRole("button", { name: "Join channel", exact: true })
    .click();
  const original = other.getByTestId("message").first();
  await original.hover();
  await original.getByRole("button", { name: "Add reaction" }).click();
  await other
    .getByRole("dialog")
    .getByRole("button", { name: /👍 thumbs up/ })
    .click();
  await expect(
    parent.getByRole("button", { name: /👍 1: Taylor/ }),
  ).toHaveAttribute("aria-pressed", "false");
  await parent.getByRole("button", { name: /👍 1/ }).click();
  await expect(original.getByRole("button", { name: /👍 2/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await original.getByRole("button", { name: /👍 2/ }).click();
  await expect(parent.getByRole("button", { name: /👍 1: You/ })).toBeVisible();
  expect(await tones()).toEqual([]);
  // Conversations reply in threads: a message offers Open thread, not Reply.
  await original.hover();
  await expect(
    original.getByRole("button", { name: "Open thread", exact: true }),
  ).toBeVisible();
  await expect(
    original.getByRole("button", { name: "Reply", exact: true }),
  ).toHaveCount(0);
  await expect(other.locator(".composer-reply")).toHaveCount(0);
  await other.getByRole("button", { name: "Switch to Markdown mode" }).click();
  const raw = other.getByLabel("Message Markdown source");
  await raw.fill("Yes !");
  await raw.press("ArrowLeft");
  await other.getByRole("button", { name: "Insert emoji" }).click();
  await other
    .getByRole("dialog")
    .getByRole("button", { name: /🎉 party popper/ })
    .click();
  await expect(raw).toHaveValue("Yes 🎉!");
  await raw.press("Control+Enter");
  const reply = page.getByTestId("message").last();
  await expect(reply).toContainText("Yes 🎉!");
  await expect(reply.locator(".reply-preview")).toHaveCount(0);
  await expect.poll(tones).toEqual(["tone:660", "tone:880"]);
  expect(await durationMs("tone:660")).toBeCloseTo(395, 0);
  await page.screenshot({ path: info.outputPath("replies.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    parent.getByRole("button", { name: "Add reaction" }),
  ).toBeVisible();
  const stamp = await parent.locator("time").boundingBox();
  const actions = await parent.locator(".message-actions").boundingBox();
  expect(stamp!.x + stamp!.width).toBeLessThanOrEqual(actions!.x);
  await page.screenshot({ path: info.outputPath("replies-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("checkbox", { name: "New messages" }).uncheck();
  await page
    .getByRole("button", { name: "Preview huddle starts sound" })
    .click();
  await expect
    .poll(tones)
    .toEqual([
      "tone:660",
      "tone:880",
      "tone:523",
      "tone:659",
      "tone:784",
      "tone:1047",
    ]);
  expect(await durationMs("tone:523")).toBeCloseTo(2500, 0);
  await page.screenshot({ path: info.outputPath("settings.png") });
  await page.reload();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await expect(
    page.getByRole("checkbox", { name: "New messages" }),
  ).not.toBeChecked();
  await expect(
    page.getByRole("checkbox", { name: "Huddle starts" }),
  ).toBeChecked();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "launch", exact: true }).click();
  await expect(reply).toContainText("Yes 🎉!");
  await raw.fill("Ready");
  await raw.press("Control+Enter");
  await expect(reply).toContainText("Ready");
  expect(await tones()).toEqual([]);
  // Quotes sent by other clients still show their parent, then its deletion.
  const parentId = await parent
    .locator("xpath=..")
    .getAttribute("data-message-id");
  const roomId = page.url().match(/\/channels\/([0-9a-f-]{36})/)![1];
  const quoted = await other.request.post(
    `/api/conversations/${roomId}/messages`,
    {
      headers: { Origin: new URL(other.url()).origin },
      data: { markdown: "Quoting the plan", replyToId: parentId },
    },
  );
  expect(quoted.status()).toBe(201);
  await expect(
    page
      .getByTestId("message")
      .filter({ hasText: "Quoting the plan" })
      .locator(".reply-preview"),
  ).toContainText("Ship 🚀 today?");
  await parent.hover();
  page.once("dialog", (dialog) => void dialog.accept());
  await parent.getByRole("button", { name: "Delete message" }).click();
  await expect(other.getByText("Original message deleted")).toBeVisible();
  await other.close();
});

test("the optional GIPHY picker searches, previews, removes and sends only a GIF id", async ({
  page,
}, info) => {
  const media = "https://media1.giphy.com/media/wave123/giphy.gif?cid=abc";
  const gif = {
    id: "wave123",
    title: "Wave GIF",
    username: "artist",
    rating: "g",
    images: { fixed_height: { url: media }, downsized: { url: media } },
  };
  const headers = { "Access-Control-Allow-Origin": "*" };
  const queries: string[] = [];
  await page.route("https://api.giphy.com/v1/gifs/**", (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("rating")).toBe("g");
    const q = url.searchParams.get("q");
    if (q) queries.push(q);
    return route.fulfill({
      headers,
      json: { data: url.pathname.endsWith("/wave123") ? gif : q ? [gif] : [] },
    });
  });
  await page.route("https://media1.giphy.com/**", (route) =>
    route.fulfill({
      headers,
      contentType: "image/gif",
      body: Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
        "base64",
      ),
    }),
  );
  await login(page);
  await createChannel(page, "gifs");
  await page.setViewportSize({ width: 390, height: 844 });
  const choose = page.getByRole("button", { name: "Choose a GIF" });
  const pick = async () => {
    await choose.click();
    const dialog = page.getByRole("dialog", { name: "Choose a GIF" });
    await expect(dialog.getByAltText("Powered by GIPHY")).toBeVisible();
    await expect(dialog.getByText("No GIFs found.")).toBeVisible();
    await dialog.getByRole("searchbox").fill("wave & smile");
    await dialog.getByRole("button", { name: "Choose Wave GIF" }).click();
    await expect(page.getByAltText("Wave GIF")).toHaveAttribute("src", media);
  };
  await pick();
  await page.getByRole("button", { name: "Remove GIF" }).click();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await pick();
  const sent = page.waitForRequest(
    (req) => req.url().endsWith("/messages") && req.method() === "POST",
  );
  await send.click();
  expect((await sent).postDataJSON()).toEqual({
    markdown: "",
    attachmentIds: [],
    giphyId: gif.id,
  });
  const posted = page.getByTestId("message").getByAltText("Wave GIF");
  await expect(posted).toHaveAttribute("src", media);
  await expect
    .poll(() => posted.evaluate((node: HTMLImageElement) => node.naturalWidth))
    .toBe(1);
  expect(queries).toEqual(["wave & smile", "wave & smile"]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("mobile.png") });
});

test("workspace activity, drafts, threads, private saves and shared pins", async ({
  page,
  browser,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  const guest = {
    email: "frankie@example.test",
    password: "test-only-guest-password",
  };
  expect(
    (
      await page.request.post("/api/admin/users", {
        headers: { Origin: new URL(page.url()).origin },
        data: { ...guest, name: "Frankie Rivers", role: "member" },
      })
    ).status(),
  ).toBe(201);
  await createChannel(page, "team-notes");
  const other = await browser.newPage();
  other.on("pageerror", (e) => errors.push(e.message));
  await login(other, guest);
  await other.getByRole("button", { name: "Browse channels" }).click();
  await other
    .getByRole("button", { name: "#team-notes", exact: true })
    .click();
  await other
    .getByRole("button", { name: "Join channel", exact: true })
    .click();
  const editor = (p: Page) =>
    p.getByRole("textbox", { name: "Message", exact: true });
  const nav = (p: Page, name: string) =>
    p.getByRole("button", { name, exact: true });
  await expect(page.getByLabel("Frankie Rivers is online")).toBeVisible();
  // Let the visible message advance the cursor before switching rooms. A
  // fast browser can otherwise leave during the read marker's debounce.
  const read = page.waitForResponse(
    (response) =>
      response.url().endsWith("/read") &&
      response.request().method() === "PUT" &&
      response.ok(),
  );
  await editor(other).fill("A roadmap for the spring");
  await expect(page.getByText("Frankie Rivers is typing…")).toBeVisible();
  await expect(
    page
      .getByRole("link", { name: "team-notes", exact: true })
      .locator(".nav-typing"),
  ).toHaveCount(0);
  await editor(other).press("Control+Enter");
  const original = page.getByTestId("message").first();
  await expect(original).toContainText("roadmap");
  await expect(page.getByText("Frankie Rivers is typing…")).toBeHidden();
  await original.hover();
  await original.getByRole("button", { name: "Pin message" }).click();
  await expect(
    other.getByTestId("message").first().getByLabel("Pinned", { exact: true }),
  ).toBeAttached();
  await original.getByRole("button", { name: "Save message" }).click();
  await expect(original.getByLabel("Saved", { exact: true })).toBeAttached();
  await nav(other, "Saved messages").click();
  await expect(other.getByRole("dialog")).not.toContainText("roadmap");
  await other.keyboard.press("Escape");
  await nav(other, "Pinned messages").click();
  await other
    .getByRole("dialog")
    .getByRole("button", { name: /roadmap/ })
    .click();
  await expect(other.getByRole("dialog")).toBeHidden();
  await read;
  await editor(page).fill("An unfinished note");
  await createChannel(page, "personal-notes");
  const team = page.getByRole("link", { name: "team-notes", exact: true });
  await expect(team.getByLabel("Draft")).toBeAttached();
  await expect(editor(page)).toHaveText("");
  await nav(other, "Mention someone").click();
  await other.getByRole("option", { name: /Alex Morgan/ }).click();
  await expect(editor(other)).toContainText("Alex Morgan");
  await editor(other).press("Control+Enter");
  await expect(team.locator(".mention-count")).toHaveText("@1");
  await expect(team.locator(".unread-count")).toHaveText("1");
  await page.screenshot({ path: info.outputPath("inbox.png") });
  await team.click();
  await expect(editor(page)).toHaveText("An unfinished note");
  await expect(page.locator(".mentioned .mention-label")).toHaveText(
    "Alex Morgan",
  );
  await expect(team.locator(".unread-count")).toHaveCount(0);
  await page.reload();
  await expect(team).toHaveAttribute("aria-current", "page");
  await expect(editor(page)).toHaveText("An unfinished note");
  await editor(page).press("Control+Enter");
  await expect(page.getByTestId("message").last()).toContainText(
    "An unfinished note",
  );
  await original.hover();
  await original.getByRole("button", { name: "Open thread" }).click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  const response = thread.getByRole("textbox", {
    name: "Message",
    exact: true,
  });
  const alsoSend = thread.getByRole("checkbox", {
    name: "Also send to #team-notes",
  });
  await expect(alsoSend).not.toBeChecked();
  // Replying happens in the thread: its messages offer no Reply to quote.
  await thread.getByTestId("message").first().hover();
  await expect(
    thread.getByRole("button", { name: "Add reaction" }).first(),
  ).toBeVisible();
  await expect(
    thread.getByRole("button", { name: "Reply", exact: true }),
  ).toHaveCount(0);
  await response.fill("Schedule a walkthrough");
  await response.press("Control+Enter");
  await expect(thread.getByRole("log")).toContainText("Schedule a walkthrough");
  await expect(thread.getByRole("log")).not.toContainText("An unfinished note");
  await expect(page).toHaveURL(/\/threads\/[0-9a-f-]{36}$/);
  // Thread replies stay out of the conversation unless also sent there.
  const history = (p: Page) => p.getByLabel("Conversation messages");
  await expect(nav(other, "1 reply")).toBeVisible();
  await expect(history(other)).not.toContainText("walkthrough");
  await expect(history(page)).not.toContainText("walkthrough");
  await alsoSend.check();
  await response.fill("Booked for Friday");
  await expect(other.getByText("Alex Morgan is typing…")).toBeVisible();
  await response.press("Control+Enter");
  await expect(alsoSend).not.toBeChecked();
  await expect(other.getByText("Alex Morgan is typing…")).toBeHidden();
  const booked = (p: Page) =>
    history(p).getByTestId("message").filter({ hasText: "Booked for Friday" });
  await expect(booked(other).locator(".reply-preview")).toContainText(
    "roadmap",
  );
  await expect(booked(page)).toBeVisible();
  await expect(nav(other, "2 replies")).toBeVisible();
  await expect(
    thread.getByTestId("message").filter({ hasText: "Booked for Friday" }),
  ).toContainText("Also sent to #team-notes");
  await page.reload();
  await expect(thread.getByRole("log")).toContainText("Schedule a walkthrough");
  await expect(history(page)).not.toContainText("walkthrough");
  await expect(booked(page)).toBeVisible();
  await page.screenshot({ path: info.outputPath("thread.png") });
  await nav(page, "Close thread").click();
  await nav(page, "Mute channel").click();
  await expect(nav(page, "Unmute channel")).toBeVisible();
  await nav(page, "Settings").click();
  await page.getByLabel("Do not disturb", { exact: false }).selectOption("60");
  await expect(page.getByLabel("Do not disturb", { exact: false })).toHaveValue(
    "active",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "personal-notes", exact: true }).click();
  await expect(team.getByLabel("Draft")).toHaveCount(0);
  await nav(page, "Search messages").click();
  await page.getByRole("searchbox", { name: "Search messages" }).fill("walkth");
  const result = page
    .getByRole("dialog")
    .getByRole("button", { name: /walkthrough/ });
  await expect(result).toBeVisible();
  await page.screenshot({ path: info.outputPath("history-search.png") });
  await result.click();
  // The reply only lives in its thread, so the result opens the thread.
  const target = thread.locator(".message-target");
  await expect(target).toContainText("walkthrough");
  await expect(page).toHaveURL(
    /\/threads\/[0-9a-f-]{36}\?message=[0-9a-f-]{36}$/,
  );
  await page.reload();
  await expect(target).toContainText("walkthrough");
  await page.goBack();
  await expect(result).toBeVisible();
  await page.goForward();
  await expect(target).toContainText("walkthrough");
  await nav(page, "Close thread").click();
  await nav(page, "Saved messages").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /roadmap/ })
    .click();
  await expect(page.locator(".message-target")).toContainText("roadmap");
  // Direct messages show a typing indicator in the sidebar both from another
  // room and while viewing the DM, clearing when typing stops or they disconnect.
  await nav(other, "New direct message").click();
  await other
    .getByRole("dialog")
    .getByRole("checkbox", { name: /Alex Morgan/ })
    .check();
  await other
    .getByRole("button", { name: "Start conversation", exact: true })
    .click();
  await expect(
    other.getByRole("heading", { name: "Alex Morgan", exact: true, level: 1 }),
  ).toBeVisible();
  const dmLink = page.getByRole("link", {
    name: "Frankie Rivers",
    exact: true,
  });
  await expect(dmLink).toBeVisible();
  await editor(other).fill("Quick question about the release");
  await expect(
    dmLink.getByRole("img", { name: "Frankie Rivers is typing…" }),
  ).toBeVisible();
  await expect(page.getByText("Frankie Rivers is typing…")).toBeHidden();
  await editor(other).fill("");
  await expect(dmLink.locator(".nav-typing")).toHaveCount(0);
  await dmLink.click();
  await nav(page, "Conversation details").click();
  await editor(other).fill("Are you free for a quick sync?");
  await expect(page.getByText("Frankie Rivers is typing…")).toBeVisible();
  await expect(
    dmLink.getByRole("img", { name: "Frankie Rivers is typing…" }),
  ).toBeVisible();
  await other.close();
  await expect(dmLink.locator(".nav-typing")).toHaveCount(0);
  await expect(page.getByText("Frankie Rivers is typing…")).toBeHidden();
  await expect(page.getByLabel("Frankie Rivers is offline")).toBeVisible();
  expect(errors).toEqual([]);
});

test("jump to first unread across a page boundary without acknowledging unseen messages", async ({
  page,
  browser,
}) => {
  await login(page);
  const headers = { Origin: new URL(page.url()).origin };
  const person = {
    email: "eddie@example.test",
    password: "test-only-guest-password",
  };
  const account = await page.request.post("/api/admin/users", {
    headers,
    data: { ...person, name: "Eddie Quinn", role: "member" },
  });
  const { user } = await account.json();
  await createChannel(page, "other-updates");
  const channel = await page.request.post("/api/conversations", {
    headers,
    data: { name: "briefings", memberIds: [user.id] },
  });
  const { conversation } = await channel.json();
  const other = await browser.newContext();
  const origin = headers.Origin;
  expect(
    (
      await other.request.post(origin + "/api/auth/login", {
        headers,
        data: person,
      })
    ).ok(),
  ).toBe(true);
  for (let n = 1; n <= 53; n++) {
    const response = await other.request.post(
      `${origin}/api/conversations/${conversation.id}/messages`,
      { headers, data: { markdown: `Briefing number ${n}.` } },
    );
    expect(response.status()).toBe(201);
  }
  await other.close();
  const room = page.getByRole("link", { name: "briefings", exact: true });
  await expect(room.locator(".unread-count")).toHaveText("53");
  await room.click();
  const first = page.getByText("Briefing number 1.", { exact: true });
  await expect(first).toBeInViewport();
  await expect(
    page.getByText("Briefing number 53.", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Load newer messages" })
    .scrollIntoViewIfNeeded();
  await page.getByRole("button", { name: /Jump to first unread/ }).click();
  await expect(first).toBeInViewport();
  await expect(room.locator(".unread-count")).toHaveText("53");
  await page.getByRole("button", { name: "Load newer messages" }).click();
  await page
    .getByText("Briefing number 53.", { exact: true })
    .scrollIntoViewIfNeeded();
  await expect(room.locator(".unread-count")).toHaveCount(0);
});

test("signed-out deep links resume after sign-in and do not bypass private membership", async ({
  page,
  browser,
}) => {
  await login(page);
  const headers = { Origin: new URL(page.url()).origin };
  const identity = {
    email: "robin@example.test",
    password: "test-only-guest-password",
  };
  const account = await page.request.post("/api/admin/users", {
    headers,
    data: { ...identity, name: "Robin Jones", role: "member" },
  });
  const { user } = await account.json();
  const create = async (name: string, memberIds: string[]) => {
    const response = await page.request.post("/api/conversations", {
      headers,
      data: { name, private: true, memberIds },
    });
    return (await response.json()).conversation.id;
  };
  const shared = await create("linked-room", [user.id]);
  const restricted = await create("another-room", []);
  const guest = await browser.newPage();
  const href = `${headers.Origin}/channels/${shared}`;
  await guest.goto(href);
  await guest.getByLabel("Email address").fill(identity.email);
  await guest.getByLabel("Password", { exact: true }).fill(identity.password);
  await guest.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    guest.getByRole("heading", { name: "linked-room", exact: true }),
  ).toBeVisible();
  await expect(
    guest.getByRole("link", { name: "linked-room", exact: true }),
  ).toHaveAttribute("href", `/channels/${shared}`);
  for (const path of [
    `/channels/${restricted}`,
    `/dm/${shared}`,
    "/admin/people",
    "/does-not-exist",
  ]) {
    await guest.goto(headers.Origin + path);
    await expect(guest.getByText("This view isn't available")).toBeVisible();
    await expect(guest.getByText("another-room")).toHaveCount(0);
    await expect(
      guest.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveCount(0);
  }
  await guest.getByRole("link", { name: "Back to workspace" }).click();
  await expect(guest).toHaveURL(href);
  await guest.close();
});

test("thread-only replies skip unread counts, and a deleted root's earliest reply takes its place live", async ({
  page,
  browser,
}, info) => {
  await login(page);
  const headers = { Origin: new URL(page.url()).origin };
  const person = {
    email: "casey@example.test",
    password: "test-only-guest-password",
  };
  const account = await page.request.post("/api/admin/users", {
    headers,
    data: { ...person, name: "Casey Lee", role: "member" },
  });
  const { user } = await account.json();
  const create = async (name: string) =>
    (
      await (
        await page.request.post("/api/conversations", {
          headers,
          data: { name, memberIds: [user.id] },
        })
      ).json()
    ).conversation;
  const lobby = await create("lobby");
  const room = await create("planning");
  const post = async (conversationId: string, data: object) => {
    const response = await page.request.post(
      `/api/conversations/${conversationId}/messages`,
      { headers, data },
    );
    expect(response.status()).toBe(201);
    return (await response.json()).message;
  };
  const guest = await (await browser.newContext()).newPage();
  await login(guest, person);
  const link = (name: string) => guest.getByRole("link", { name, exact: true });
  const planning = link("planning");
  await link("lobby").click();
  await expect(guest).toHaveURL(new RegExp(`/channels/${lobby.id}$`));
  const root = await post(room.id, { markdown: "Root topic" });
  await expect(planning.locator(".unread-count")).toHaveText("1");
  await planning.click();
  const history = guest.getByLabel("Conversation messages");
  await expect(history).toContainText("Root topic");
  await expect(planning.locator(".unread-count")).toHaveCount(0);
  await link("lobby").click();
  await post(room.id, {
    markdown: `First thread note for @[Casey Lee](mention:${user.id})`,
    replyToId: root.id,
    threadOnly: true,
  });
  // A fresh directory renders the list and its badges together.
  await guest.reload();
  await expect(planning).toBeVisible();
  await expect(planning.locator(".unread-count")).toHaveCount(0);
  await expect(planning.locator(".mention-count")).toHaveCount(0);
  await post(room.id, { markdown: "Also sent note", replyToId: root.id });
  await expect(planning.locator(".unread-count")).toHaveText("1");
  await planning.click();
  const rows = history.getByTestId("message");
  await expect(rows).toHaveText([/Root topic/, /Also sent note/]);
  await expect(
    history.getByRole("button", { name: "2 replies", exact: true }),
  ).toBeVisible();
  await guest.screenshot({ path: info.outputPath("thread-hidden.png") });
  const removed = await page.request.delete(`/api/messages/${root.id}`, {
    headers,
  });
  expect(removed.ok()).toBe(true);
  await expect(rows).toHaveText([/First thread note/, /Also sent note/]);
  await expect(
    history.getByRole("button", { name: "1 reply", exact: true }),
  ).toBeVisible();
  await guest.reload();
  await expect(rows).toHaveText([/First thread note/, /Also sent note/]);

  const dm = await page.request.post("/api/dms", {
    headers,
    data: { userIds: [user.id] },
  });
  const { conversation } = await dm.json();
  const topic = await post(conversation.id, { markdown: "A direct question" });
  await page.goto(`/dm/${conversation.id}/threads/${topic.id}`);
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  await expect(
    thread.getByRole("checkbox", { name: "Also send as direct message" }),
  ).not.toBeChecked();
  await page.screenshot({ path: info.outputPath("dm-thread.png") });
  await guest.close();
});

test("users can DM themselves with one private reusable conversation", async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);

  await page
    .getByRole("button", { name: "New direct message", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  const selfOption = dialog.getByRole("checkbox").first();
  await expect(selfOption).toHaveAccessibleName(/Alex Morgan \(you\)/);
  await selfOption.check();
  await dialog
    .getByRole("button", { name: "Start conversation", exact: true })
    .click();

  await expect(page).toHaveURL(/\/dm\/[0-9a-f-]{36}$/);
  const selfDmUrl = page.url();
  const selfDmId = selfDmUrl.split("/").pop()!;
  await expect(
    page.getByRole("heading", {
      name: "Alex Morgan (you)",
      exact: true,
      level: 1,
    }),
  ).toBeVisible();
  await expect(page.locator(".chat-header")).toContainText(
    "Only visible to you",
  );
  await expect(page.locator(".composer-footnote")).toContainText(
    "Only visible to you",
  );
  const selfLink = page.getByRole("link", {
    name: "Alex Morgan (you)",
    exact: true,
  });
  await expect(selfLink).toHaveCount(1);
  await expect(selfLink.locator("i.online")).toBeVisible();

  await page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Private note to myself");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page.getByTestId("message").filter({ hasText: "Private note to myself" }),
  ).toHaveCount(1);
  await expect(selfLink.locator(".unread-count")).toHaveCount(0);

  await page.reload();
  await expect(
    page.getByTestId("message").filter({ hasText: "Private note to myself" }),
  ).toHaveCount(1);

  // Opening a self-DM again reuses the existing conversation instead of duplicating it.
  await page
    .getByRole("button", { name: "New direct message", exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("checkbox", { name: /Alex Morgan \(you\)/ })
    .check();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Start conversation", exact: true })
    .click();
  await expect(page).toHaveURL(selfDmUrl);
  await expect(selfLink).toHaveCount(1);

  // Another user cannot see or read the self-DM.
  const headers = { Origin: new URL(page.url()).origin };
  const otherAccount = {
    email: "self-dm-other@example.test",
    password: "test-only-self-dm-password",
  };
  await page.request.post("/api/admin/users", {
    headers,
    data: { ...otherAccount, name: "Morgan Park", role: "member" },
  });
  const otherContext = await browser.newContext();
  const other = await otherContext.newPage();
  await login(other, otherAccount);
  await expect(
    other.getByRole("link", { name: /Alex Morgan \(you\)/ }),
  ).toHaveCount(0);
  expect(
    (
      await other.request.get(`/api/conversations/${selfDmId}/messages`)
    ).status(),
  ).toBe(404);
  await otherContext.close();
  expect(errors).toEqual([]);
});
