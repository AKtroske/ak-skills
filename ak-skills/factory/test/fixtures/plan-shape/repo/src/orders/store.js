// Orders kept in memory, in the order they were placed.
export function createStore() {
  const orders = [];
  let next = 1;
  return {
    add(customer, items) {
      const order = { id: next++, customer, items, status: 'open' };
      orders.push(order);
      return order;
    },
    get(id) {
      return orders.find((o) => o.id === id) ?? null;
    },
    list() {
      return orders.slice();
    },
  };
}
