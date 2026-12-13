import {
  expect,
  type Page,
  type FrameLocator,
  type Frame,
} from "@playwright/test";
type Scope = Page | FrameLocator | Frame;
export async function settings(root: Scope) {
  await root.locator(".orilla-skin").hover({ position: { x: 10, y: 10 } });
  const button = root.getByRole("button", {
    name: "Settings",
    exact: true,
  });
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
}
export async function submenu(root: Scope, name: string) {
  await settings(root);
  await root.getByRole("menuitem", { name: new RegExp("^" + name) }).click();
}
export async function closeSettings(root: Scope) {
  const button = root.getByRole("button", {
    name: "Settings",
    exact: true,
  });
  if ((await button.getAttribute("aria-expanded")) === "true")
    await button.click();
}
export async function choose(
  root: Scope,
  name: string,
  value: string | RegExp,
) {
  await submenu(root, name);
  await root
    .getByRole("menuitemradio", {
      name: value,
      exact: typeof value === "string",
    })
    .click();
  await closeSettings(root);
}
export async function selected(
  root: Scope,
  name: string,
  value: string | RegExp,
) {
  await submenu(root, name);
  await expect(
    root.getByRole("menuitemradio", {
      name: value,
      exact: typeof value === "string",
    }),
  ).toHaveAttribute("aria-checked", "true");
  await closeSettings(root);
}
export async function openChapters(root: Scope) {
  const details = root.locator(".orilla-chapters");
  if ((await details.getAttribute("open")) === null)
    await details.locator("summary").click();
}
