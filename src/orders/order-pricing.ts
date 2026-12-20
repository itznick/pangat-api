// ─────────────────────────────────────────────────────────────────────────────
// src/orders/order-pricing.ts
//
// The ONE place an order's lines are priced, shared by guest ordering (POST /orders) and staff edits (PATCH /orders/:id/items).
// Nothing the browser sends about money is used: base price, add-on prices, GST and service charge all come from the database,
// and every amount is worked out in whole paise so float rounding can never move a bill by a paisa.
// ─────────────────────────────────────────────────────────────────────────────

import { BadRequestException } from '@nestjs/common';
import { ModifierType } from '../common/enums/index.js';
import type { MenuItem } from '../menu/entities/menu-item.entity.js';
import type { Modifier } from '../menu/entities/modifier.entity.js';
import type { SelectedModifierSnapshot } from './entities/order-item.entity.js';

/** Most add-ons one dish line may carry; far above any real menu, it only stops a payload that lists thousands. */
export const MAX_MODIFIERS_PER_LINE = 30;

export interface ModifierSelection {
  name: string;
  /** The add-on group's id. Sent by current clients; older carts send only the option name. */
  modifierId?: string;
}

/** Rupees (number or numeric string) to whole paise; refuses anything that is not a finite, non-negative amount. */
export function toPaise(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new BadRequestException(`${what} has an invalid price. Please ask the staff to check the menu.`);
  }
  return Math.round(n * 100);
}

export const fromPaise = (paise: number): number => Math.round(paise) / 100;

/** A percentage of an amount in paise, rounded half-up to the paisa (the same rounding the bill prints). */
export function percentOfPaise(amountPaise: number, percent: unknown): number {
  const pct = Number(percent);
  if (!Number.isFinite(pct) || pct < 0) return 0;
  return Math.round((amountPaise * pct) / 100);
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

/**
 * Check a line's add-on choices against the dish's own groups and price them.
 * - each choice must name an option that exists on THIS dish (by group id when given, otherwise by an option name that only one group has)
 * - a "choose one" (SINGLE) group takes at most one option, and no option may be chosen twice
 * - every required group must be answered
 */
export function verifyModifiers(
  menuItem: Pick<MenuItem, 'name'> & { modifiers?: Modifier[] | null },
  selections: ModifierSelection[] | undefined | null,
): { snapshots: SelectedModifierSnapshot[]; unitAddOnPaise: number } {
  const groups = (menuItem.modifiers || []).filter((g) => g && Array.isArray(g.options));
  const picks = Array.isArray(selections) ? selections : [];
  if (picks.length > MAX_MODIFIERS_PER_LINE) {
    throw new BadRequestException(`Too many add-ons selected for '${menuItem.name}'.`);
  }

  const perGroup = new Map<string, number>();
  const seen = new Set<string>();
  const snapshots: SelectedModifierSnapshot[] = [];
  let unitAddOnPaise = 0;

  for (const pick of picks) {
    const optKey = norm(pick?.name);
    if (!optKey) throw new BadRequestException(`An add-on for '${menuItem.name}' has no name.`);

    let group: Modifier | undefined;
    if (pick.modifierId) {
      group = groups.find((g) => g.id === String(pick.modifierId));
      if (!group || !group.options.some((o) => norm(o.name) === optKey)) {
        throw new BadRequestException(`Invalid modifier selection '${pick.name}' for item '${menuItem.name}'`);
      }
    } else {
      const candidates = groups.filter((g) => g.options.some((o) => norm(o.name) === optKey));
      if (candidates.length === 0) {
        throw new BadRequestException(`Invalid modifier selection '${pick.name}' for item '${menuItem.name}'`);
      }
      if (candidates.length > 1) {
        throw new BadRequestException(`The add-on '${pick.name}' on '${menuItem.name}' is ambiguous. Please remove the dish and add it again.`);
      }
      group = candidates[0];
    }

    const option = group.options.find((o) => norm(o.name) === optKey)!;
    const dupKey = `${group.id}:${optKey}`;
    if (seen.has(dupKey)) {
      throw new BadRequestException(`'${option.name}' was selected twice for '${menuItem.name}'.`);
    }
    seen.add(dupKey);

    const count = (perGroup.get(group.id) || 0) + 1;
    perGroup.set(group.id, count);
    if (group.type === ModifierType.SINGLE && count > 1) {
      throw new BadRequestException(`Choose only one option for '${group.name}' on '${menuItem.name}'.`);
    }

    const pricePaise = toPaise(option.price, `The add-on '${option.name}'`);
    unitAddOnPaise += pricePaise;
    snapshots.push({ name: option.name, price: fromPaise(pricePaise), group: group.name });
  }

  for (const g of groups) {
    if (g.isRequired && !perGroup.get(g.id) && g.options.length > 0) {
      throw new BadRequestException(`Please choose ${g.name} for '${menuItem.name}'.`);
    }
  }

  return { snapshots, unitAddOnPaise };
}

export interface OrderTotals {
  subtotal: number;
  gstAmount: number;
  serviceChargeAmount: number;
  deliveryFee: number;
  totalAmount: number;
}

/**
 * Bill totals from a subtotal in paise.
 *
 * `gstOnCharges` (the rule for every order placed from migration 025 on): the service charge and the delivery fee the
 * restaurant charges are part of the taxable value (CGST Act, section 15), so GST is charged on
 * food + service charge + delivery fee. Older orders were billed with GST on the food alone and keep that rule when edited.
 */
export function computeTotals(
  subtotalPaise: number,
  gstPercent: unknown,
  serviceChargePercent: unknown,
  deliveryFeePaise = 0,
  gstOnCharges = true,
): OrderTotals {
  const servicePaise = percentOfPaise(subtotalPaise, serviceChargePercent);
  const taxablePaise = gstOnCharges ? subtotalPaise + servicePaise + deliveryFeePaise : subtotalPaise;
  const gstPaise = percentOfPaise(taxablePaise, gstPercent);
  return {
    subtotal: fromPaise(subtotalPaise),
    gstAmount: fromPaise(gstPaise),
    serviceChargeAmount: fromPaise(servicePaise),
    deliveryFee: fromPaise(deliveryFeePaise),
    totalAmount: fromPaise(subtotalPaise + gstPaise + servicePaise + deliveryFeePaise),
  };
}

/** The amounts of an order that its tax documents need. */
export interface TaxedOrder {
  totalAmount: number | string;
  gstAmount?: number | string | null;
  subtotal?: number | string | null;
  gstOnCharges?: boolean | null;
}

/** Taxable value of a whole bill in paise: food + charges for orders under the GST-on-charges rule, the food alone before it (T-097). */
export function taxableBasePaise(order: TaxedOrder): number {
  const total = Math.round(Number(order.totalAmount || 0) * 100);
  const gst = Math.round(Number(order.gstAmount || 0) * 100);
  return order.gstOnCharges ? total - gst : Math.round(Number(order.subtotal || 0) * 100);
}

/**
 * The taxable value and GST a credit note reverses (T-116): its share of the bill, worked out on the running total so that
 * the credit notes of one bill always add up to the bill's own GST and taxable value, to the paisa, once it is fully refunded.
 */
export function taxSplitForCredit(order: TaxedOrder, refundedBefore: number, amount: number): { taxableValue: number; gstAmount: number } {
  const totalPaise = Math.round(Number(order.totalAmount || 0) * 100);
  if (totalPaise <= 0) return { taxableValue: 0, gstAmount: 0 };
  const gstPaise = Math.round(Number(order.gstAmount || 0) * 100);
  const basePaise = taxableBasePaise(order);
  const before = Math.min(totalPaise, Math.max(0, Math.round(refundedBefore * 100)));
  const through = Math.min(totalPaise, before + Math.max(0, Math.round(amount * 100)));
  const share = (whole: number, upTo: number) => Math.round((whole * upTo) / totalPaise);
  return {
    gstAmount: fromPaise(share(gstPaise, through) - share(gstPaise, before)),
    taxableValue: fromPaise(share(basePaise, through) - share(basePaise, before)),
  };
}

/** GST slabs in use for restaurant and related supplies; a rate worked back from rounded amounts snaps to the nearest one. */
const GST_SLABS = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

/**
 * The GST rate to print on a bill (T-117). Orders from migration 026 on carry the outlet's configured rate. Older orders work it
 * back from the rounded GST and taxable value, which drifts (Rs 42.30 at 18% gives 17.99%), so the result snaps to the nearest
 * slab when it is within the rounding error of a paisa; anything else is printed as worked out.
 */
export function gstRateForBill(storedPercent: unknown, gstRupees: number, taxableRupees: number): number {
  if (storedPercent !== null && storedPercent !== undefined && storedPercent !== '' && Number.isFinite(Number(storedPercent))) {
    return Math.round(Number(storedPercent) * 100) / 100;
  }
  if (!(taxableRupees > 0)) return 0;
  const worked = (gstRupees / taxableRupees) * 100;
  const tolerance = 0.5 / taxableRupees + 0.001; // half a paisa of GST, as a percentage of the taxable value
  const nearest = GST_SLABS.reduce((a, b) => (Math.abs(b - worked) < Math.abs(a - worked) ? b : a));
  return Math.abs(nearest - worked) <= tolerance ? nearest : Math.round(worked * 100) / 100;
}

/** The parts of an order that decide its service charge. */
export interface ServiceChargeState {
  serviceChargeIncluded?: boolean | null;
  serviceChargePercent?: number | string | null;
  serviceChargeAmount?: number | string | null;
  subtotal?: number | string | null;
}

/**
 * Whether an order carries the optional service charge. Orders from migration 027 on record the guest's choice. A row read without
 * that column (an older copy, a test double) is read as migration 027 reads it: before 027 every order was charged at the rate it
 * stored, so a stored rate or a charge above zero means included.
 */
export function serviceChargeIncluded(order: ServiceChargeState): boolean {
  if (order.serviceChargeIncluded === true || order.serviceChargeIncluded === false) return order.serviceChargeIncluded;
  return Number(order.serviceChargeAmount || 0) > 0 || Number(order.serviceChargePercent || 0) > 0;
}

/**
 * The service charge rate an order was offered: the rate stored when it was placed (T-081), or for older orders the rate implied
 * by their amounts, or failing both the outlet's current rate.
 */
export function offeredServiceRate(order: ServiceChargeState, outletRate: unknown = 0): number {
  const stored = order.serviceChargePercent;
  if (stored !== null && stored !== undefined && stored !== '' && Number(stored) > 0) return Number(stored);
  const sub = Math.round(Number(order.subtotal || 0) * 100);
  const svc = Math.round(Number(order.serviceChargeAmount || 0) * 100);
  if (sub > 0 && svc > 0) return (svc * 100) / sub;
  const outlet = Number(outletRate);
  return Number.isFinite(outlet) && outlet > 0 ? outlet : 0;
}

/** The rate the bill is priced with: the offered rate when the guest chose the charge, 0 when they did not. */
export function appliedServiceRate(order: ServiceChargeState, outletRate: unknown = 0): number {
  return serviceChargeIncluded(order) ? offeredServiceRate(order, outletRate) : 0;
}
