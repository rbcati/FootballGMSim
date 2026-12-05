// The header's long-simulation items ("Sim to Season", "Sim to Playoffs",
// "Sim to Offseason") live in the portal speed menu opened by the header's
// "Action menu" trigger. Each still opens the "Confirm long simulation" dialog.
export async function openSpeedMenuItem(page, label, { timeout = 10_000 } = {}) {
  const menu = page.getByTestId('header-speed-menu');
  if (!(await menu.isVisible().catch(() => false))) {
    await page.getByTestId('header-speed-trigger').click({ timeout });
  }
  await page.getByRole('menuitem', { name: label, exact: true }).click({ timeout });
}
