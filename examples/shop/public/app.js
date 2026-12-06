// Atelier demo shop front end. Plain DOM code, cart kept in localStorage.
const app = document.getElementById("app");
const money = (n) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const cart = {
  get: () => JSON.parse(localStorage.getItem("cart") ?? "[]"),
  set(items) {
    localStorage.setItem("cart", JSON.stringify(items));
    renderCount();
  },
  add(id) {
    const items = cart.get();
    const line = items.find((x) => x.id === id);
    if (line) line.qty += 1;
    else items.push({ id, qty: 1 });
    cart.set(items);
  },
};

function renderCount() {
  document.querySelector('[data-testid="cart-count"]').textContent = cart.get().reduce((n, x) => n + x.qty, 0);
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  setTimeout(() => (el.textContent = ""), 2500);
}

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status });
  return data;
}

const post = (path, payload) =>
  api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });

async function productsPage() {
  app.innerHTML = "<h1>Products</h1><p>Loading...</p>";
  let products;
  try {
    products = await api("/api/products");
  } catch {
    app.innerHTML = '<h1>Products</h1><p role="alert">Could not load products. Please try again.</p>';
    return;
  }
  app.innerHTML = `<h1>Products</h1><ul class="products">${products
    .map(
      (p) => `<li class="product" data-testid="product-${p.id}">
        <h2>${esc(p.name)}</h2>
        <p class="price">${money(p.price)}</p>
        <p class="stock">${p.stock > 0 ? `${p.stock} in stock` : "Out of stock"}</p>
        <button data-id="${p.id}" ${p.stock > 0 ? "" : "disabled"}>Add to cart</button>
      </li>`,
    )
    .join("")}</ul>`;
  app.querySelectorAll("button[data-id]").forEach((btn) =>
    btn.addEventListener("click", () => {
      cart.add(btn.dataset.id);
      toast(`Added ${products.find((p) => p.id === btn.dataset.id).name} to your cart`);
    }),
  );
}

async function cartPage() {
  app.innerHTML = "<h1>Your cart</h1><p>Loading...</p>";
  const q = await post("/api/cart/quote", { items: cart.get() });
  if (q.lines.length === 0) {
    app.innerHTML = '<h1>Your cart</h1><p>Your cart is empty.</p><a href="/">Continue shopping</a>';
    return;
  }
  app.innerHTML = `<h1>Your cart</h1>
    <table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>
    ${q.lines
      .map(
        (l) => `<tr data-testid="line-${l.id}"><td>${esc(l.name)}</td><td>${l.qty}</td><td>${money(l.price)}</td><td>${money(l.lineTotal)}</td></tr>`,
      )
      .join("")}
    </tbody></table>
    <dl class="totals">
      <dt>Subtotal</dt><dd data-testid="subtotal">${money(q.subtotal)}</dd>
      <dt>Shipping</dt><dd data-testid="shipping">${q.shipping === 0 ? "Free" : money(q.shipping)}</dd>
      <dt>Total</dt><dd data-testid="total">${money(q.total)}</dd>
    </dl>
    <a href="/checkout">Checkout</a>`;
}

async function checkoutPage() {
  const q = await post("/api/cart/quote", { items: cart.get() });
  app.innerHTML = `<h1>Checkout</h1>
    <p>Amount due: <strong data-testid="amount-due">${money(q.total)}</strong></p>
    <form>
      <label>Email <input name="email" type="email" required autocomplete="email"></label>
      <button type="submit">Place order</button>
      <p id="form-error" role="alert"></p>
    </form>`;
  const form = app.querySelector("form");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    try {
      const order = await post("/api/orders", { items: cart.get(), email: form.email.value });
      cart.set([]);
      location.assign(`/order/${order.id}`);
    } catch (err) {
      document.getElementById("form-error").textContent = err.message;
    }
  });
}

async function orderPage() {
  const id = location.pathname.split("/").pop();
  try {
    const o = await api(`/api/orders/${id}`);
    app.innerHTML = `<h1>Order confirmed</h1>
      <p>Order <strong data-testid="order-id">#${esc(o.id)}</strong> for <span data-testid="order-email">${esc(o.email)}</span></p>
      <p>Total paid: <strong data-testid="order-total">${money(o.total)}</strong></p>`;
  } catch {
    app.innerHTML = '<h1>Order</h1><p role="alert">We could not find this order.</p>';
  }
}

renderCount();
({ index: productsPage, cart: cartPage, checkout: checkoutPage, order: orderPage })[document.body.dataset.page]();
