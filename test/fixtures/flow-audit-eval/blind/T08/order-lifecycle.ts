export type OrderStatus = 'pending' | 'reserved' | 'fulfilled' | 'cancelled';

export interface Order {
  id: string;
  sku: string;
  qty: number;
  status: OrderStatus;
  shipmentId: string | null;
}

export class OrderLifecycle {
  private orders = new Map<string, Order>();
  private availableStock = new Map<string, number>();

  constructor(initialStock: Record<string, number>) {
    for (const [sku, qty] of Object.entries(initialStock)) {
      this.availableStock.set(sku, qty);
    }
  }

  getStock(sku: string): number {
    return this.availableStock.get(sku) ?? 0;
  }

  getOrder(id: string): Order | undefined {
    const o = this.orders.get(id);
    return o ? { ...o } : undefined;
  }

  reserve(id: string, sku: string, qty: number): Order {
    if (qty <= 0) throw new RangeError('qty must be positive');
    if (this.orders.has(id)) throw new Error(`Order already exists: ${id}`);
    const stock = this.getStock(sku);
    if (stock < qty) throw new Error(`Insufficient stock for ${sku}`);
    this.availableStock.set(sku, stock - qty);
    const order: Order = { id, sku, qty, status: 'reserved', shipmentId: null };
    this.orders.set(id, order);
    return { ...order };
  }

  cancel(id: string): boolean {
    const order = this.orders.get(id);
    if (!order) return false;
    if (order.status === 'fulfilled' || order.status === 'cancelled') return false;
    order.status = 'cancelled';
    this.availableStock.set(order.sku, this.getStock(order.sku) + order.qty);
    return true;
  }

  /** Carrier webhook callback confirming shipment completion. */
  confirmShipment(id: string, shipmentId: string): boolean {
    const order = this.orders.get(id);
    if (!order) return false;
    if (order.status !== 'fulfilled') {
      order.status = 'fulfilled';
      order.shipmentId = shipmentId;
      return true;
    }
    return false;
  }
}
