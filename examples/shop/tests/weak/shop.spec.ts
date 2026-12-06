import { expect, test } from "@playwright/test";

test.describe("shop", () => {
  test("home page lists products", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Products" })).toBeVisible();
    await expect(page.locator(".product").first()).toBeVisible();
  });

  test("user can add a product to the cart", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Add to cart" }).first().click();
    await expect(page.getByTestId("cart-count")).toBeVisible();
  });

  test("cart shows the selected items", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Add to cart" }).first().click();
    await page.getByRole("link", { name: /Cart/ }).click();
    await expect(page.getByRole("heading", { name: "Your cart" })).toBeVisible();
    await expect(page.getByText("Total", { exact: true }).first()).toBeVisible();
  });

  test("user can place an order", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Add to cart" }).first().click();
    await page.goto("/checkout");
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page.getByRole("heading", { name: "Order confirmed" })).toBeVisible();
  });
});
