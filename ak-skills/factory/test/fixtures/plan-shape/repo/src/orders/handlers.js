// Each handler takes the store and what the request carries, and returns { status, body }.
export const listOrders = (store) => ({ status: 200, body: store.list() });

export function placeOrder(store, { body }) {
  if (!body?.customer || !Array.isArray(body.items)) return { status: 400, body: { error: 'customer and items are required' } };
  return { status: 201, body: store.add(body.customer, body.items) };
}
