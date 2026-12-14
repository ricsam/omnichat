import { test, expect, type Page } from "@playwright/test";
const admin = {
  email: "admin@example.test",
  password: "test-admin-password-omnichat",
};
const member = {
  email: "jamie@example.test",
  password: "test-member-password-omnichat",
};
async function login(page: Page, account = admin) {
  await page.goto("/");
  await page.getByLabel("Email address").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Create channel", exact: true }),
  ).toBeVisible();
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
  await page.getByRole("button", { name: "Workspace administration" }).click();
  await page.getByRole("button", { name: "Add person" }).click();
  await page.getByLabel("Full name").fill("Jamie Chen");
  await page.getByLabel("Email", { exact: true }).fill(member.email);
  await page.getByLabel("Password", { exact: true }).fill(member.password);
  await page.getByRole("button", { name: "Save person" }).click();
  await expect(page.getByText("User saved.")).toBeVisible();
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
  await expect(
    other.getByRole("button", { name: "Workspace administration" }),
  ).toHaveCount(0);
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
  await original.hover();
  await original
    .getByRole("button", { name: "Edit message", exact: true })
    .click();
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
  await page.getByRole("dialog").getByRole("checkbox").check();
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
  await other.getByRole("button", { name: "Alex Morgan", exact: true }).click();
  await expect(
    other.getByText("A private hello, just between us."),
  ).toBeVisible();
  await other.getByRole("button", { name: "Conversation details" }).click();
  await expect(
    other.getByText("No files in the loaded messages."),
  ).toBeVisible();
  await expect(other.getByRole("link", { name: /launch.png/ })).toHaveCount(0);
  // User suspension closes the member's event stream and revokes their session.
  await page.getByRole("button", { name: "Workspace administration" }).click();
  const person = page.locator(".person-row").filter({ hasText: "Jamie Chen" });
  const options = person.getByRole("button", {
    name: "Member options for Jamie Chen",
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
  await page.getByRole("button", { name: "general", exact: true }).click();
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
  await page
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await page.getByLabel("Channel name").fill("keyboard");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Create channel", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "keyboard", exact: true }),
  ).toBeVisible();
  const rich = page.getByRole("textbox", { name: "Message", exact: true });
  await rich.fill("A draft");
  await rich.press("Enter");
  await expect(page.getByTestId("message")).toHaveCount(0);
  await rich.press("Control+Enter");
  await expect(page.getByTestId("message")).toHaveCount(1);
  await rich.fill("Still editing");
  await page.getByRole("button", { name: "⌘ / Ctrl + Enter to send" }).click();
  const keyboard = page.getByRole("group", { name: "Keyboard" });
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
