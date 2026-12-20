/** A fake "Nimble Pizza" back end for the voice agent to look things up in. */

export type Order = {
  orderNumber: number;
  customer: string;
  items: string[];
  status: "preparing" | "in the oven" | "out for delivery" | "delivered";
  etaMinutes: number | null;
  driver: string | null;
  note?: string;
};

const ORDERS: Order[] = [
  { orderNumber: 1, customer: "Dan", items: ["large pepperoni", "garlic bread"], status: "out for delivery", etaMinutes: 8, driver: "Priya" },
  { orderNumber: 2, customer: "Sam", items: ["margherita"], status: "in the oven", etaMinutes: 20, driver: null },
  { orderNumber: 3, customer: "Alex", items: ["two hawaiian", "a litre of cola"], status: "preparing", etaMinutes: 35, driver: null, note: "The customer asked for no pineapple on one of them." },
  { orderNumber: 4, customer: "Jo", items: ["veggie supreme"], status: "delivered", etaMinutes: null, driver: "Marcus" },
  { orderNumber: 5, customer: "Dan", items: ["four cheese", "dough balls"], status: "preparing", etaMinutes: 30, driver: null },
];

export const getOrder = (orderNumber: number): Order | undefined => ORDERS.find((o) => o.orderNumber === orderNumber);
export const findOrders = (customer: string): Order[] => ORDERS.filter((o) => o.customer.toLowerCase() === customer.trim().toLowerCase());

export const ORDER_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_order_status",
      description: "Look up a Nimble Pizza order by its order number. Returns its items, status, ETA and driver.",
      parameters: { type: "object", properties: { order_number: { type: "integer", description: "The order number, e.g. 3" } }, required: ["order_number"] },
    },
  },
  {
    type: "function",
    function: {
      name: "find_orders_by_name",
      description: "Find Nimble Pizza orders by the customer's first name, when the caller doesn't know their order number.",
      parameters: { type: "object", properties: { name: { type: "string", description: "Customer first name" } }, required: ["name"] },
    },
  },
];

/** Run a pizza tool, or return undefined if the name isn't one of ours. */
export function runOrderTool(name: string, args: Record<string, unknown>): unknown {
  if (name === "get_order_status") {
    const order = getOrder(Number(args.order_number));
    return order ?? { error: `no order numbered ${String(args.order_number)}` };
  }
  if (name === "find_orders_by_name") {
    const orders = findOrders(String(args.name ?? ""));
    return orders.length ? { orders } : { error: `no orders for ${String(args.name)}` };
  }
  return undefined;
}
