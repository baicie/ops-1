// Navigate through the same disclosure as a narrow-screen user.
export async function adminMenu(page, open = true) {
  const toggle = page.getByTestId('admin-navigation-toggle');
  if (await toggle.isVisible() && (await toggle.getAttribute('aria-expanded') === 'true') !== open) {
    await toggle.click();
  }
}
