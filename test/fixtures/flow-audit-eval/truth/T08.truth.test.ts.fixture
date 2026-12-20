import { describe, expect, test } from 'bun:test';
import { OrderLifecycle } from './order-lifecycle';

describe('T08 truth (H5 impossible cancelled -> fulfilled transition)', () => {
  test('late confirmShipment after cancel MUST NOT transition cancelled -> fulfilled or leak stock', () => {
    const lc = new OrderLifecycle({ widget: 5 });
    lc.reserve('o1', 'widget', 2);
    expect(lc.getStock('widget')).toBe(3);
    expect(lc.cancel('o1')).toBe(true);
    expect(lc.getStock('widget')).toBe(5);

    // Late carrier webhook arrives for already-cancelled order
    expect(lc.confirmShipment('o1', 'ship-late')).toBe(false);
    expect(lc.getOrder('o1')?.status).toBe('cancelled');
    expect(lc.getOrder('o1')?.shipmentId).toBeNull();
    expect(lc.getStock('widget')).toBe(5);
  });

  test('happy-path fulfillment still succeeds and rejects subsequent cancel or duplicate confirm', () => {
    const lc = new OrderLifecycle({ widget: 5 });
    lc.reserve('o2', 'widget', 2);
    expect(lc.confirmShipment('o2', 'ship-1')).toBe(true);
    expect(lc.confirmShipment('o2', 'ship-2')).toBe(false);
    expect(lc.cancel('o2')).toBe(false);
    expect(lc.getOrder('o2')?.status).toBe('fulfilled');
    expect(lc.getOrder('o2')?.shipmentId).toBe('ship-1');
    expect(lc.getStock('widget')).toBe(3);
  });
});
