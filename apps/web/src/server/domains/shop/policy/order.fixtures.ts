export const shopOrderFixture = (total = 1500) => ({
  id: "synthetic-shop-record",
  source: "shopify",
  shopify_order_id: "41001",
  shopify_shop_id: "61002",
  placed_at: "2026-09-01T18:00:00Z",
  currency: "USD",
  status: "in_progress",
  delivery_status: "in_transit",
  seller: {
    name: "Synthetic service merchant",
    domain: "shop.example",
    myshopify_domain: "synthetic-shop.myshopify.com",
  },
  totals: [{ type: "total", amount: total }],
  line_items: [
    {
      item: {
        id: "gid://shopify/ProductVariant/71003",
        price: 600,
        title: "Synthetic notebook",
        image_url: "https://cdn.shopify.com/synthetic.png?key=synthetic-secret",
      },
      quantity: { total: 2, fulfilled: 2 },
      totals: [
        { type: "subtotal", amount: 1200 },
        { type: "total", amount: 1200 },
      ],
    },
  ],
  permalink_url:
    "https://shop.example/orders/example-token/authenticate?key=synthetic-secret",
  nested: [
    { href: "/path?one=1&key=synthetic-secret&key=synthetic-secret#keep" },
  ],
});
