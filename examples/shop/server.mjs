// Demo shop for pyrite: a small, realistic web app with a JSON API.
// No dependencies. Stateless except for placed orders, so parallel tests don't interfere.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "public");
const PORT = Number(process.env.PORT ?? 4173);

const PRODUCTS = [
  { id: "p1", name: "Linen Shirt", price: 49.5, stock: 12 },
  { id: "p2", name: "Canvas Tote", price: 18, stock: 0 },
  { id: "p3", name: "Merino Scarf", price: 64.9, stock: 5 },
];
const SHIPPING = 4.95;
const FREE_SHIPPING_FROM = 100;
const orders = new Map();
let nextOrder = 1000;

const round = (n) => Math.round(n * 100) / 100;

function quote(items) {
  const lines = [];
  for (const { id, qty } of items ?? []) {
    const p = PRODUCTS.find((x) => x.id === id);
    if (!p || !Number.isInteger(qty) || qty < 1) continue;
    lines.push({ id: p.id, name: p.name, price: p.price, qty, lineTotal: round(p.price * qty) });
  }
  const subtotal = round(lines.reduce((s, l) => s + l.lineTotal, 0));
  const shipping = subtotal === 0 || subtotal >= FREE_SHIPPING_FROM ? 0 : SHIPPING;
  return { lines, subtotal, shipping, total: round(subtotal + shipping) };
}

async function body(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

function send(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

const PAGES = { "/": "index.html", "/cart": "cart.html", "/checkout": "checkout.html" };
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;

  if (path === "/api/products" && req.method === "GET") return send(res, 200, PRODUCTS);

  if (path === "/api/cart/quote" && req.method === "POST") return send(res, 200, quote((await body(req)).items));

  if (path === "/api/orders" && req.method === "POST") {
    const { items, email } = await body(req);
    if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return send(res, 422, { error: "A valid email is required" });
    }
    const q = quote(items);
    if (q.lines.length === 0) return send(res, 422, { error: "Your cart is empty" });
    const order = { id: String(nextOrder++), email, status: "confirmed", ...q };
    orders.set(order.id, order);
    return send(res, 201, order);
  }

  const orderMatch = path.match(/^\/api\/orders\/(\d+)$/);
  if (orderMatch && req.method === "GET") {
    const order = orders.get(orderMatch[1]);
    return order ? send(res, 200, order) : send(res, 404, { error: "Order not found" });
  }

  const file = PAGES[path] ?? (path.startsWith("/order/") ? "order.html" : path.slice(1));
  try {
    const content = await readFile(join(ROOT, file));
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(content);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  }
});

server.listen(PORT, () => console.log(`demo shop on http://localhost:${PORT}`));
