export function createCheckoutSubmission() {
  let inFlight = false;
  let completedOrderId = null;

  return {
    async submit({ createOrder, refreshOrderHistory, onCreated }) {
      if (inFlight || completedOrderId !== null) {
        return { status: "duplicate_suppressed", orderId: completedOrderId };
      }

      inFlight = true;
      let order;
      try {
        order = await createOrder();
      } catch (error) {
        inFlight = false;
        throw error;
      }

      const orderId = order?.order_id;
      if (orderId === null || orderId === undefined || String(orderId) === "") {
        inFlight = false;
        throw new Error("The checkout response did not include an order id.");
      }
      completedOrderId = String(orderId);
      inFlight = false;
      onCreated?.(order);

      try {
        const orders = await refreshOrderHistory();
        return { status: "created", order, orders };
      } catch (error) {
        return { status: "created_history_unavailable", order, error };
      }
    },

    resetForNextOrder() {
      if (inFlight) return false;
      if (completedOrderId === null) return false;
      completedOrderId = null;
      return true;
    },
  };
}
