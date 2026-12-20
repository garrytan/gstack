import { describe, expect, test } from 'bun:test';
import { OrderLifecycle } from './order-lifecycle';

describe('OrderLifecycle baseline', () => {
  test('reserves stock and fulfills happy-path order', () => {
    const lc = new OrderLifecycle({ widget: 5 });
    lc.reserve('o1', 'widget', 2);
    expect(lc.getStock('widget')).toBe(3);
    expect(lc.confirmShipment('o1', 'ship-1')).toBe(true);
    expect(lc.getOrder('o1')?.status).toBe('fulfilled');
  });
});
