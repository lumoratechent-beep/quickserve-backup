import { OrderStatus, type CartItem, type Restaurant } from '../src/types.js';
import { ensureKdsItemIdentities } from './kdsOrderState.js';

const normalizeKey = (value: unknown): string => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

export const withInitialOnlineItemStatuses = (restaurant: Restaurant, items: CartItem[]): CartItem[] => {
  const kitchenEnabled = restaurant.kitchenEnabled === true;
  const departments = Array.isArray(restaurant.kitchenDivisions) ? restaurant.kitchenDivisions : [];
  const routedCategories = new Set(departments.flatMap(department => (
    Array.isArray(department?.categories) ? department.categories.map(normalizeKey) : []
  )));
  return ensureKdsItemIdentities(items.map(item => {
    const kdsRouted = kitchenEnabled && (departments.length === 0 || routedCategories.has(normalizeKey(item.category)));
    return {
      ...item,
      kdsRouted,
      status: kdsRouted ? OrderStatus.PENDING : OrderStatus.SERVED,
    };
  }));
};
