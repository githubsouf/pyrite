import { expect, test } from "@playwright/test";

const addToCart = (page: import("@playwright/test").Page, id: string) =>
  page.getByTestId(`product-${id}`).getByRole("button", { name: "Add to cart" }).click();

test.describe("shop", () => {
  test("lists every product with its price and stock", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".product")).toHaveCount(3);
    const shirt = page.getByTestId("product-p1");
    await expect(shirt.getByRole("heading")).toHaveText("Linen Shirt");
    await expect(shirt.locator(".price")).toHaveText("$49.50");
    await expect(shirt.locator(".stock")).toHaveText("12 in stock");
    const tote = page.getByTestId("product-p2");
    await expect(tote.getByRole("heading")).toHaveText("Canvas Tote");
    await expect(tote.locator(".price")).toHaveText("$18.00");
    await expect(tote.getByRole("button", { name: "Add to cart" })).toBeDisabled();
    await expect(page.getByTestId("product-p3").locator(".price")).toHaveText("$64.90");
  });

  test("explains when the catalogue cannot load", async ({ page }) => {
    await page.route("**/api/products", (route) => route.fulfill({ status: 503, json: { error: "down" } }));
    await page.goto("/");
    await expect(page.getByRole("alert")).toHaveText("Could not load products. Please try again.");
  });

  test("adding a product updates the badge and confirms it", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "p1");
    await expect(page.getByTestId("cart-count")).toHaveText("1");
    await expect(page.getByRole("status")).toHaveText("Added Linen Shirt to your cart");
  });

  test("cart computes line totals and free shipping from $100", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "p1");
    await addToCart(page, "p1");
    await addToCart(page, "p3");
    await page.getByRole("link", { name: /Cart/ }).click();
    await expect(page.getByTestId("line-p1").locator("td")).toHaveText(["Linen Shirt", "2", "$49.50", "$99.00"]);
    await expect(page.getByTestId("line-p3").locator("td")).toHaveText(["Merino Scarf", "1", "$64.90", "$64.90"]);
    await expect(page.getByTestId("subtotal")).toHaveText("$163.90");
    await expect(page.getByTestId("shipping")).toHaveText("Free");
    await expect(page.getByTestId("total")).toHaveText("$163.90");
  });

  test("cart charges shipping under $100", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "p1");
    await page.goto("/cart");
    await expect(page.getByTestId("shipping")).toHaveText("$4.95");
    await expect(page.getByTestId("total")).toHaveText("$54.45");
  });

  test("checkout places the order and shows the confirmation", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "p3");
    await page.goto("/checkout");
    await expect(page.getByTestId("amount-due")).toHaveText("$69.85");
    await page.getByLabel("Email").fill("ada@example.com");
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page).toHaveURL(/\/order\/\d+$/);
    await expect(page.getByRole("heading")).toHaveText("Order confirmed");
    await expect(page.getByTestId("order-email")).toHaveText("ada@example.com");
    await expect(page.getByTestId("order-total")).toHaveText("$69.85");
    await expect(page.getByTestId("cart-count")).toHaveText("0");
  });

  test("checkout rejects an invalid email", async ({ page }) => {
    await page.goto("/");
    await addToCart(page, "p1");
    await page.goto("/checkout");
    const email = page.getByLabel("Email");
    await email.fill("not-an-email");
    await page.getByRole("button", { name: "Place order" }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    expect(await email.evaluate((el: HTMLInputElement) => el.validity.valid)).toBe(false);
  });
});
