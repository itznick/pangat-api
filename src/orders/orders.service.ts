import { SlidingWindowLimiter } from '../common/security/sliding-window.js';
import { sameSecret } from '../common/security/same-secret.js';
import { issueBillNumber, issueCreditNote } from '../billing/document-numbers.js';
import { PRIVACY_POLICY_VERSION } from '../platform/compliance.js';
import { assertPlatformMerchantAccess } from '../common/guards/platform-merchant-access.js';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import { checkGeofence } from '../restaurants/geofence.js';
import { getOrderingStatus, resolveOperations, upiOffered } from '../restaurants/operations.js';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In, Not } from 'typeorm';
import { appliedServiceRate, computeTotals, fromPaise, gstRateForBill, offeredServiceRate, serviceChargeIncluded, taxSplitForCredit, toPaise, verifyModifiers } from './order-pricing.js';
import { InsufficientStockException } from '../inventory/insufficient-stock.exception.js';

import * as crypto from 'crypto';
import { getSetting } from '../platform/settings.service.js';
import { decideFeature, getOrgAccess } from '../subscriptions/subscription-access.js';
import { Order } from './entities/order.entity.js';
import { OrderItem, SelectedModifierSnapshot } from './entities/order-item.entity.js';
import { Restaurant } from '../restaurants/entities/restaurant.entity.js';
import { matchTable } from '../tables/table-lookup.js';
import { guestVerificationChannel, readGuestProof } from '../guest-verification/guest-proof.js';
import { Table } from '../tables/entities/table.entity.js';
import { MenuItem } from '../menu/entities/menu-item.entity.js';
import { Modifier } from '../menu/entities/modifier.entity.js';
import { CreateOrderDto } from './dto/create-order.dto.js';
import { RegressOrderStatusDto } from './dto/regress-order-status.dto.js';
import { CancelOrderDto } from './dto/cancel-order.dto.js';
import { EditOrderItemsDto } from './dto/edit-order-items.dto.js';
import { ProcessRefundDto } from './dto/process-refund.dto.js';
import {
  OrderStatus,
  OrderType,
  PaymentMethod,
  PaymentStatus,
  TableStatus,
  StaffRole,
  AuditAction,
} from '../common/enums/index.js';
import { EventsGateway } from '../events/events.gateway.js';
import { AuditService } from '../audit/audit.service.js';
import { onlineOffered } from '../payments/online-offered.js';
import { InventoryService } from '../inventory/inventory.service.js';

/** Public ordering needs no sign-in, so a flood from one place must not drown an outlet's kitchen. Real service never comes near these. */
const outletOrderLimiter = new SlidingWindowLimiter(Number(process.env.PUBLIC_ORDER_BURST_PER_OUTLET) || 60, 5 * 60_000);
const tableOrderLimiter = new SlidingWindowLimiter(Number(process.env.PUBLIC_ORDER_BURST_PER_TABLE) || 6, 5 * 60_000);
/** A takeaway or delivery has no table, so the person is counted instead. */
const guestOrderLimiter = new SlidingWindowLimiter(Number(process.env.PUBLIC_ORDER_BURST_PER_GUEST) || 6, 5 * 60_000);

/** Set by the payments module on start-up. Orders never import payments, so there is no circular dependency. */
export interface OnlineRefunder {
  /** Refund `amountRupees` of the order's online payment to the customer. Idempotent per key. Returns the Razorpay refund id. */
  refundForOrder(orderId: string, amountRupees: number, idempotencyKey: string): Promise<string>;
}

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepo: Repository<OrderItem>,
    @InjectRepository(Restaurant)
    private readonly restaurantRepo: Repository<Restaurant>,
    @InjectRepository(Table)
    private readonly tableRepo: Repository<Table>,
    @InjectRepository(MenuItem)
    private readonly menuItemRepo: Repository<MenuItem>,
    @InjectRepository(Modifier)
    private readonly modifierRepo: Repository<Modifier>,
    private readonly eventsGateway: EventsGateway,
    private readonly auditService: AuditService,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly inventoryService?: InventoryService,
  ) {}

  private onlinePayments?: OnlineRefunder;
  setOnlinePayments(h: OnlineRefunder) {
    this.onlinePayments = h;
  }

  /**
   * What the guest asked for, reduced to what matters and hashed: the same idempotency key with the same request is a retry
   * (the original order is returned); the same key with a DIFFERENT request is a conflict. Prices and names sent by the client
   * are ignored (the server recomputes them), so they never affect the hash. Neither do the table key and the guest's proof.
   */
  static requestHashOf(dto: CreateOrderDto): string {
    const norm = {
      r: String(dto.restaurantSlug || '').trim().toLowerCase(),
      t: dto.orderType || OrderType.DINE_IN,
      tb: String(dto.tableNumber || '').trim().toUpperCase(),
      n: String(dto.customerName || '').trim(),
      p: String(dto.customerPhone || '').trim(),
      a: String(dto.deliveryAddress || '').trim(),
      i: String(dto.deliveryInstructions || '').trim(),
      pm: dto.paymentMethod || null,
      sc: dto.addServiceCharge === true,
      items: (dto.items || []).map((i) => ({
        m: i.menuItemId,
        q: i.quantity,
        mods: (i.selectedModifiers || []).map((x) => String(x.name || '').trim().toLowerCase()).sort(),
        n: String(i.notes || '').trim(),
      })),
    };
    return crypto.createHash('sha256').update(JSON.stringify(norm)).digest('hex');
  }

  private async replayOrConflict(already: Order, dto: CreateOrderDto, hash: string): Promise<Order> {
    const outlet = await this.restaurantRepo.findOne({ where: { id: already.restaurantId } });
    const sameOutlet = Boolean(outlet && outlet.slug === dto.restaurantSlug.trim().toLowerCase());
    const sameRequest = !already.requestHash || already.requestHash === hash; // orders from before request hashing have none
    if (sameOutlet && sameRequest) return already;
    throw new ConflictException({
      message: 'This idempotency key was already used for a different request. Start a new order to send different items.',
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
  }

  async create(dto: CreateOrderDto, idempotencyKey: string, staffUser?: { role?: string; restaurantId?: string | null; organizationId?: string | null } | null): Promise<Order> {
    const requestHash = OrdersService.requestHashOf(dto);
    // Retried request (flaky network, double tap): hand back the order that was already created
    const already = await this.orderRepo.findOne({ where: { idempotencyKey }, relations: { items: true } });
    if (already) return this.replayOrConflict(already, dto, requestHash);
    const cleanSlug = dto.restaurantSlug.trim().toLowerCase();
    const restaurant = await this.restaurantRepo.findOne({
      where: [{ slug: cleanSlug }, { slug: dto.restaurantSlug.trim() }],
    });

    if (!restaurant) {
      throw new NotFoundException(`Restaurant '${dto.restaurantSlug}' not found`);
    }

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Order must contain at least one item');
    }

    const tooBusy = () => new HttpException('This outlet is receiving a very high number of orders right now. Please ask a staff member to take your order.', HttpStatus.TOO_MANY_REQUESTS);
    // Staff of this outlet (a walk-in taken at the counter) are not guests, so the guest flood limits do not apply to them (T-094)
    const outletStaff = Boolean(staffUser && staffUser.role && staffUser.role !== StaffRole.CHEF && (
      (staffUser.restaurantId && staffUser.restaurantId === restaurant.id) ||
      (!staffUser.restaurantId && staffUser.organizationId && staffUser.organizationId === restaurant.organizationId)
    ));
    if (!outletStaff) {
      // Is the guest at the restaurant? (The flood limits are counted at the very end, so refused attempts never use up the allowance.)
      const here = checkGeofence(resolveOperations(restaurant.operations).geofence, dto.orderType || OrderType.DINE_IN, dto.location);
      if (!here.ok) throw new ForbiddenException({ message: here.message, code: here.code });
    }

    // Platform-wide switch (incident response) and per-restaurant feature access
    if (getSetting<boolean>('general.publicOrderingEnabled') === false) {
      throw new BadRequestException('Ordering is temporarily unavailable. Please ask the staff for help.');
    }
    // An outlet deactivated in the Super Admin console takes no orders
    if (restaurant.isActive === false) throw new BadRequestException('This outlet is not taking orders right now. Please ask the staff for help.');
    // Platform feature switch for QR ordering (global kill switch or a per-restaurant override)
    if (restaurant.organizationId) {
      // QR ordering is a plan feature (plan + platform kill switch + per-restaurant override), decided by the shared resolver
      const q = await decideFeature(this.dataSource, restaurant.organizationId, 'QR_ORDERING');
      if (!q.allowed) throw new BadRequestException('This outlet is not taking orders right now. Please ask the staff for help.');
    }
    // A lapsed subscription closes the outlet to new guest orders until the owner renews
    if (restaurant.organizationId) {
      const access = await getOrgAccess(this.dataSource, restaurant.organizationId);
      if (access.blocked) {
        throw new BadRequestException('This outlet is not taking orders right now. Please ask the staff for help.');
      }
    }

    // Operating rules: pause switch, opening hours, and which order types / payments are offered
    const ordering = getOrderingStatus(restaurant.operations);
    if (!ordering.accepting) {
      throw new BadRequestException(ordering.message || 'This outlet is not taking orders right now');
    }
    const ops = resolveOperations(restaurant.operations);

    const orderType = dto.orderType || OrderType.DINE_IN;
    if (
      (orderType === OrderType.DINE_IN && !ops.orderTypes.dineIn) ||
      (orderType === OrderType.TAKEAWAY && !ops.orderTypes.takeaway) ||
      (orderType === OrderType.DELIVERY && !ops.orderTypes.delivery)
    ) {
      throw new BadRequestException('This order type is not available at this outlet right now');
    }
    // UPI needs the outlet's setting ON *and* an owner-confirmed UPI ID: without either, there is nowhere safe to send the guest's money
    if (dto.paymentMethod === PaymentMethod.UPI_INSTANT && !upiOffered(restaurant)) {
      throw new BadRequestException('UPI payment is not available at this outlet right now. Please choose another payment method.');
    }
    // Online needs the outlet's own switch, the platform's, and a connected, usable Razorpay account of the restaurant
    if (dto.paymentMethod === PaymentMethod.ONLINE && !(await onlineOffered(this.dataSource, restaurant))) {
      throw new BadRequestException('Online payment is not available at this outlet right now. Please choose another payment method.');
    }
    if (
      (dto.paymentMethod === PaymentMethod.UPI_INSTANT && !ops.payments.upi) ||
      (dto.paymentMethod === PaymentMethod.PAY_AT_COUNTER && !ops.payments.payAtCounter) ||
      (dto.paymentMethod === PaymentMethod.COD && !ops.payments.cod)
    ) {
      throw new BadRequestException('This payment method is not accepted at this outlet');
    }
    let finalTableNumber: string | null = null;
    let table: Table | null = null;

    if (orderType === OrderType.DINE_IN) {
      if (!dto.tableNumber || !dto.tableNumber.trim()) {
        throw new BadRequestException('Table number is required for dine-in orders');
      }
      const rawTable = dto.tableNumber.trim().toUpperCase();
      table = await this.tableRepo.findOne({ where: { restaurantId: restaurant.id, tableNumber: rawTable } });
      // Not written exactly as stored ("5" for "T05"): compare against the outlet's own tables, section letter included
      if (!table) table = matchTable(await this.tableRepo.find({ where: { restaurantId: restaurant.id } }), rawTable);

      if (!table) {
        throw new BadRequestException(`Table '${dto.tableNumber}' does not exist in restaurant '${restaurant.name}'`);
      }
      // The number alone proves nothing: anyone can change T01 to T02 in the address bar. The key is only in that table's own QR code.
      if (!outletStaff) {
        const secret = await this.tableRepo.findOne({ where: { id: table.id }, select: { id: true, qrToken: true } });
        if (!sameSecret(dto.tableKey, secret?.qrToken)) {
          throw new ForbiddenException({
            message: 'Please scan the QR code on your table again. This link cannot order for this table. If it does not work, ask a staff member to take your order.',
            code: 'TABLE_KEY_INVALID',
          });
        }
      }
      finalTableNumber = table.tableNumber;
    } else {
      // TAKEAWAY or DELIVERY must NOT require or assign a table
      if (dto.tableNumber && dto.tableNumber.trim()) {
        throw new BadRequestException(`Table assignment is only permitted for dine-in orders, not ${orderType}`);
      }
      finalTableNumber = null;
    }

    // Validation for Takeaway and Delivery customer details
    // DPDP: personal details are only collected from someone who has accepted the privacy notice, and we keep the proof
    // A guest who confirmed a code accepted the notice before it was sent. Their confirmed contact is the one that counts.
    const verifyBy = outletStaff ? null : guestVerificationChannel();
    const guest = verifyBy ? readGuestProof(dto.verificationToken, restaurant.id) : null;
    const typedPersonalData = Boolean(dto.customerName?.trim() || dto.customerPhone?.trim() || dto.deliveryAddress?.trim());
    const hasPersonalData = typedPersonalData || Boolean(guest);
    if (typedPersonalData && dto.consentAccepted !== true) {
      throw new BadRequestException('Please accept the Privacy Notice to continue. We use your name and phone only to prepare and deliver your order.');
    }
    // A parcel taken at the counter by staff needs no guest name: the counter hands it over in person (T-094)
    if (orderType === OrderType.TAKEAWAY && !outletStaff && (!dto.customerName || !dto.customerName.trim())) {
      throw new BadRequestException('Customer name is required for takeaway / parcel pickup');
    }

    if (orderType === OrderType.DELIVERY) {
      if (!dto.customerName || !dto.customerName.trim()) {
        throw new BadRequestException('Customer name is required for delivery orders');
      }
      if (!verifyBy && !dto.customerPhone?.trim()) {
        throw new BadRequestException('Customer contact phone is required for delivery orders');
      }
      if (!dto.deliveryAddress || !dto.deliveryAddress.trim()) {
        throw new BadRequestException('Delivery address is required for delivery orders');
      }
      if (dto.paymentMethod === PaymentMethod.PAY_AT_COUNTER) {
        throw new BadRequestException('Pay at counter is not available for delivery orders. Please select UPI or Cash on Delivery (COD).');
      }
    } else {
      if (dto.paymentMethod === PaymentMethod.COD) {
        throw new BadRequestException('Cash on Delivery (COD) is only available for delivery orders.');
      }
    }
    // The column holds 15 characters: a number typed with extra spaces or hyphens ("+91 987 654 3210") is kept without them
    let customerPhone = guest?.phone ?? (dto.customerPhone?.trim() || null);
    if (customerPhone && customerPhone.length > 15) customerPhone = customerPhone.replace(/[ -]/g, '');
    if (customerPhone && customerPhone.length > 15) throw new BadRequestException('Enter a valid phone number');

    // Server-Side Verification: Do NOT trust client-supplied item names, prices, or modifier amounts.
    // Every dish and add-on is reloaded from the database (this outlet's, available, not deleted) and priced in whole paise.
    const { orderItems, subtotalPaise } = await this.priceLines(restaurant, dto.items);

    // Delivery is priced by the outlet's own rules (Settings → Operations → Delivery), never by the client
    let deliveryFeePaise = 0;
    if (orderType === OrderType.DELIVERY) {
      deliveryFeePaise = toPaise(ops.delivery.feeRupees, 'The delivery fee');
      const minPaise = toPaise(ops.delivery.minOrderRupees, 'The minimum delivery order');
      if (subtotalPaise < minPaise) {
        throw new BadRequestException(`The minimum order for delivery is ₹${fromPaise(minPaise).toFixed(2)}. Please add more items or choose takeaway.`);
      }
    }
    // 0% GST is a legitimate setting (e.g. unregistered outlets): only fall back when the value is missing
    // The service charge is optional: only on the bill when the guest chose it (CCPA guidelines, 4 July 2022; Delhi High Court,
    // 28 March 2025). The rate is the outlet's, never the request's.
    const offeredServicePct = Number(restaurant.serviceChargePercentage ?? 0) > 0 ? Number(restaurant.serviceChargePercentage) : 0;
    const includeService = dto.addServiceCharge === true && offeredServicePct > 0;
    const totals = computeTotals(subtotalPaise, restaurant.gstPercentage ?? 5, includeService ? offeredServicePct : 0, deliveryFeePaise);
    // The menu got dearer while the dish sat in the guest's cart: ask again instead of charging more than the screen said.
    // A cheaper bill, or a rounding difference under a rupee, goes through.
    if (dto.expectedTotal !== undefined && totals.totalAmount - dto.expectedTotal >= 1) {
      throw new ConflictException({
        message: `Prices have changed since you opened the menu. The total is now ₹${totals.totalAmount.toFixed(2)}. Please check your order and place it again.`,
        code: 'PRICE_CHANGED',
      });
    }

    // Last of all, once the order itself is fine: who is ordering? Nothing is stored and the kitchen hears nothing until they are confirmed.
    if (verifyBy && !guest) {
      throw new ForbiddenException({ message: 'Please confirm it is you with the code we send you. Your order goes to the kitchen right after.', code: 'VERIFICATION_REQUIRED' });
    }
    // Flood protection (see limiter definitions above)
    if (!outletStaff) {
      if (!outletOrderLimiter.allow(restaurant.id)) throw tooBusy();
      if (table && !tableOrderLimiter.allow(table.id)) throw tooBusy();
      if (guest && !table && !guestOrderLimiter.allow(`${restaurant.id}:${guest.email}`)) throw tooBusy();
    }

    // High-Entropy IDs: Replace enumerable sequential/4-digit IDs with high-entropy tracking token
    const trackingToken = crypto.randomBytes(24).toString('hex');
    const orderId = `ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    // Security & Data Integrity: Never auto-mark orders as PAID without verified gateway confirmation.
    // Both PAY_AT_COUNTER and UPI_INSTANT initialize as PENDING until confirmed by cashier or payment webhook.
    const paymentStatus = PaymentStatus.PENDING;

    const order = this.orderRepo.create({
      id: orderId,
      trackingToken,
      restaurantId: restaurant.id,
      orderType,
      tableNumber: finalTableNumber,
      consentVersion: hasPersonalData ? PRIVACY_POLICY_VERSION : null,
      consentAt: hasPersonalData ? new Date() : null,
      customerName: dto.customerName ? dto.customerName.trim() : null,
      customerPhone,
      customerEmail: guest?.email ?? null,
      contactVerifiedAt: guest ? new Date() : null,
      contactChannel: guest ? verifyBy : null,
      deliveryAddress: dto.deliveryAddress ? dto.deliveryAddress.trim() : null,
      deliveryInstructions: dto.deliveryInstructions ? dto.deliveryInstructions.trim() : null,
      deliveryFee: totals.deliveryFee,
      orderStatus: OrderStatus.RECEIVED,
      paymentStatus,
      paymentMethod: dto.paymentMethod || (orderType === OrderType.DELIVERY ? PaymentMethod.COD : PaymentMethod.PAY_AT_COUNTER),
      subtotal: totals.subtotal,
      gstAmount: totals.gstAmount,
      serviceChargeAmount: totals.serviceChargeAmount,
      serviceChargePercent: offeredServicePct, // the rate offered, so it can be added or removed later at the same rate
      serviceChargeIncluded: includeService,
      gstPercent: Number(restaurant.gstPercentage ?? 5), // the rate this bill is printed with and edits re-price with (T-117)
      gstOnCharges: true,
      totalAmount: totals.totalAmount,
      refundAmount: 0.00,
      idempotencyKey,
      requestHash,
      items: orderItems,
    });

    // The order and its stock deduction are ONE transaction (T-043): either both happen or neither does, and the kitchen is only told
    // about an order once it is committed.
    // Decided BEFORE the transaction: inside it every query must use its one connection, or concurrent orders exhaust the pool (T-074)
    const deductStock = this.inventoryService ? await this.inventoryService.isInventoryEntitled(restaurant.id) : false;
    let savedOrder: Order;
    try {
      savedOrder = await this.dataSource.transaction(async (em) => {
        // Hold the table for the length of the order: a table being removed at this moment waits, sees the order and stays (see TablesService.remove)
        if (table) {
          const gone = await em.query('SELECT 1 AS gone WHERE NOT EXISTS (SELECT 1 FROM tables WHERE id = $1 FOR KEY SHARE)', [table.id]);
          if (gone.length) throw new BadRequestException(`Table '${table.tableNumber}' was just removed. Please ask the staff for help.`);
        }
        const persisted = await em.getRepository(Order).save(order);
        if (this.inventoryService && deductStock) {
          await this.inventoryService.deductInventoryForOrder(
            restaurant.id,
            persisted.id,
            orderItems.map((i) => ({ menuItemId: i.menuItemId!, quantity: i.quantity, name: i.name })),
            em,
          );
        }
        return persisted;
      });
    } catch (err) {
      // A concurrent duplicate of the same request lost the race on the UNIQUE key: return the winner
      if ((err as any)?.code === '23505' && String((err as any)?.detail || '').includes('idempotency_key')) {
        const winner = await this.orderRepo.findOne({ where: { idempotencyKey }, relations: { items: true } });
        if (winner) return this.replayOrConflict(winner, dto, requestHash);
      }
      // Stock levels are internal: the guest only learns which dish ran out (T-042)
      if (err instanceof InsufficientStockException) {
        if (this.inventoryService) void this.inventoryService.syncDishAvailability(restaurant.id).catch(() => undefined);
        throw new BadRequestException(err.guestMessage());
      }
      throw err;
    }
    if (this.inventoryService) {
      await this.inventoryService.syncDishAvailability(restaurant.id).catch(() => undefined);
    }

    // Update table status to PREPPING if found
    if (table) {
      table.status = TableStatus.PREPPING;
      await this.tableRepo.save(table);
      this.eventsGateway.emitTableStatus(restaurant.slug, table);
    }

    // Emit live KOT event to KDS & Admin rooms
    this.eventsGateway.emitNewOrder(restaurant.slug, {
      ...savedOrder,
      tableNumber: finalTableNumber,
      restaurant: { slug: restaurant.slug, name: restaurant.name },
    });

    return savedOrder;
  }

  /**
   * Price every requested line from the database: the dish must belong to this outlet, exist and be available; add-ons are checked
   * against the dish's own groups (see order-pricing.ts). Returns the order lines and the subtotal in paise.
   * `allowUnavailable` lets a staff edit keep a dish that sold out after it was ordered, up to the quantity already on the order.
   */
  private async priceLines(
    restaurant: { id: string; name?: string | null },
    items: CreateOrderDto['items'],
    allowUnavailable: Map<string, number> = new Map(),
    manager?: EntityManager,
  ): Promise<{ orderItems: OrderItem[]; subtotalPaise: number }> {
    // Inside a transaction, read on its connection (T-074)
    const menuItems = manager ? manager.getRepository(MenuItem) : this.menuItemRepo;
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('Order must contain at least one item');
    }
    const cache = new Map<string, MenuItem | null>();
    const load = async (rawId: unknown): Promise<MenuItem | null> => {
      const id = String(rawId ?? '').trim();
      if (!cache.has(id)) {
        try {
          cache.set(id, await menuItems.findOne({ where: { id }, relations: { modifiers: true } }));
        } catch (err) {
          // A malformed id reaching the uuid column is the caller's mistake (400), never a server error
          if ((err as any)?.code === '22P02') cache.set(id, null);
          else throw err;
        }
      }
      return cache.get(id) ?? null;
    };
    const requestedQty = new Map<string, number>();

    let subtotalPaise = 0;
    const orderItems: OrderItem[] = [];
    for (const itemDto of items) {
      const menuItem = await load(itemDto?.menuItemId);
      if (!menuItem) {
        throw new BadRequestException(`Menu item with ID '${itemDto?.menuItemId}' does not exist`);
      }
      // Verify item belongs strictly to this restaurant
      if (menuItem.restaurantId !== restaurant.id) {
        throw new BadRequestException(`Menu item '${menuItem.name}' does not belong to restaurant '${restaurant.name ?? ''}'`);
      }
      const quantity = Number(itemDto.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
        throw new BadRequestException(`Quantity for '${menuItem.name}' must be a whole number from 1 to 99`);
      }
      const totalQty = (requestedQty.get(menuItem.id) || 0) + quantity;
      requestedQty.set(menuItem.id, totalQty);
      // The 99 limit is per dish, not per line: two lines of 99 of the same dish are one order of 198 (T-079)
      if (totalQty > 99) {
        throw new BadRequestException(`At most 99 of '${menuItem.name}' can be ordered at once`);
      }
      if (menuItem.isAvailable === false && totalQty > (allowUnavailable.get(menuItem.id) || 0)) {
        throw new BadRequestException(`Item '${menuItem.name}' is currently unavailable (out of stock)`);
      }

      const basePaise = toPaise(menuItem.price, `'${menuItem.name}'`);
      const { snapshots, unitAddOnPaise } = verifyModifiers(menuItem, itemDto.selectedModifiers);
      subtotalPaise += (basePaise + unitAddOnPaise) * quantity;

      orderItems.push(
        this.orderItemRepo.create({
          menuItemId: menuItem.id,
          name: menuItem.name,
          price: fromPaise(basePaise),
          quantity,
          selectedModifiers: snapshots,
          notes: itemDto.notes ? String(itemDto.notes).trim().slice(0, 500) || null : null,
        }),
      );
    }
    return { orderItems, subtotalPaise };
  }

  async findAll(
    restaurantSlug?: string,
    filters?: {
      status?: string;
      paymentStatus?: string;
      startDate?: string;
      endDate?: string;
      page?: number;
      limit?: number;
    },
  ): Promise<Order[]> {
    if (!restaurantSlug) {
      return [];
    }

    const cleanSlug = restaurantSlug.trim().toLowerCase();
    const restaurant = await this.restaurantRepo.findOne({
      where: [{ slug: cleanSlug }, { slug: restaurantSlug.trim() }],
    });

    if (!restaurant) {
      return [];
    }

    const page = Math.min(1_000_000, Math.max(1, Math.trunc(filters?.page || 1)));
    const limit = Math.min(100, Math.max(1, Math.trunc(filters?.limit || 50)));
    const skip = (page - 1) * limit;

    const query = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.items', 'item')
      .where('order.restaurantId = :restaurantId', { restaurantId: restaurant.id });

    if (filters?.status) {
      const s = filters.status.toUpperCase();
      if (s === 'ARCHIVED') {
        query.andWhere('order.orderStatus IN (:...archivedStatuses)', {
          archivedStatuses: [OrderStatus.COMPLETED, OrderStatus.CANCELLED],
        });
      } else if (s === 'OPEN') {
        // Everything still being worked on, however old: the dashboard's table map needs every open order (T-087)
        query.andWhere('order.orderStatus NOT IN (:...closedStatuses)', {
          closedStatuses: [OrderStatus.COMPLETED, OrderStatus.CANCELLED],
        });
      } else if (Object.values(OrderStatus).includes(s as OrderStatus)) {
        query.andWhere('order.orderStatus = :status', { status: s });
      }
    }

    if (filters?.paymentStatus) {
      const ps = filters.paymentStatus.toUpperCase();
      if (Object.values(PaymentStatus).includes(ps as PaymentStatus)) {
        query.andWhere('order.paymentStatus = :paymentStatus', { paymentStatus: ps });
      }
    }

    if (filters?.startDate) {
      const start = new Date(filters.startDate);
      if (!isNaN(start.getTime())) {
        query.andWhere('order.createdAt >= :startDate', { startDate: start.toISOString() });
      }
    }

    if (filters?.endDate) {
      const end = new Date(filters.endDate);
      if (!isNaN(end.getTime())) {
        query.andWhere('order.createdAt <= :endDate', { endDate: end.toISOString() });
      }
    }

    query.orderBy('order.createdAt', 'DESC').skip(skip).take(limit);

    return query.getMany();
  }

  async findOne(id: string): Promise<Order> {
    const order = await this.orderRepo.findOne({
      where: [{ id }, { trackingToken: id }],
      relations: { items: true, restaurant: true },
    });

    if (!order) {
      throw new NotFoundException(`Order '${id}' not found`);
    }

    return order;
  }

  /**
   * The printable tax invoice for one order, computed from the stored amounts (never recomputed from today's menu or rates).
   * Same access rules as the order itself: staff of the outlet, or the diner holding the tracking token. The kitchen role never gets bills.
   */
  async getBill(idOrToken: string, token: string | undefined, user?: any) {
    const authorised: any = await this.findOrderForCaller(idOrToken, token, user);
    // (the kitchen role's own dinner bill, opened with its tracking token, comes back as the guest projection and is fine)
    if (user && user.role === StaffRole.CHEF && !user.isPlatformAdmin && authorised.restaurantId) {
      throw new ForbiddenException('Bills are not available to the kitchen role');
    }
    // A guest with a tracking link is authorised against a restricted projection that has no outlet or tax-document fields. The bill needs the
    // full record, so load it (authorisation has already passed: this is the same order the caller proved they may see).
    const order: any = authorised.restaurantId
      ? authorised
      : await this.orderRepo.findOne({ where: { id: authorised.id }, relations: { items: true, restaurant: true } });
    if (!order) throw new NotFoundException('Order not found');
    const r = order.restaurant ?? (await this.restaurantRepo.findOne({ where: { id: order.restaurantId } }));
    const money = (n: unknown) => Math.round(Number(n || 0) * 100) / 100;
    const itemsTotal = money(order.subtotal);
    // GST is on food + service charge + delivery fee for orders placed under that rule, on the food alone before it (T-097)
    const taxable = order.gstOnCharges
      ? money(itemsTotal + money(order.serviceChargeAmount) + money(order.deliveryFee))
      : itemsTotal;
    const gst = money(order.gstAmount);
    const cgst = money(gst / 2); // intra-state supply: the GST is split equally between CGST and SGST
    const creditNotes = await this.orderRepo.manager.query(
      `SELECT number, amount, reason, taxable_value AS "taxableValue", gst_amount AS "gstAmount", issued_at AS "issuedAt"
         FROM tax_documents WHERE order_id = $1 AND kind = 'CREDIT_NOTE' ORDER BY issued_at ASC`,
      [order.id],
    );
    return {
      status: order.billNumber ? 'ISSUED' : 'PROVISIONAL',
      billNumber: order.billNumber ?? null,
      issuedAt: order.billIssuedAt ?? null,
      restaurant: {
        name: r?.name, branchArea: r?.branchArea ?? null, phone: r?.phone ?? null,
        gstin: r?.gstin ?? null, fssaiLicense: r?.fssaiLicense ?? null, hsnSac: r?.hsnSac || '9963',
      },
      order: { id: order.id, type: order.orderType, table: order.tableNumber ?? null, createdAt: order.createdAt, customerName: order.customerName ?? null },
      items: (order.items || []).map((i: any) => {
        const mods = Array.isArray(i.selectedModifiers) ? i.selectedModifiers : [];
        const unit = money(Number(i.price) + mods.reduce((a: number, m: any) => a + Number(m.price || 0), 0));
        return { name: i.name, quantity: Number(i.quantity), unitPrice: unit, amount: money(unit * Number(i.quantity)), modifiers: mods.map((m: any) => m.name) };
      }),
      itemsTotal,
      /** true: service charge and delivery fee are inside the taxable value, so the bill lists them before GST */
      gstOnCharges: Boolean(order.gstOnCharges),
      taxableValue: taxable,
      // The configured rate the order was placed with (T-117). Older orders work it back from the rounded amounts and snap to
      // the nearest GST slab, so an 18% bill no longer prints 17.99%.
      gst: { ratePercent: gstRateForBill(order.gstPercent, gst, taxable), cgst, sgst: money(gst - cgst), total: gst },
      serviceCharge: money(order.serviceChargeAmount),
      deliveryFee: money(order.deliveryFee),
      total: money(order.totalAmount),
      payment: { method: order.paymentMethod, status: order.paymentStatus, settledAt: order.settledAt ?? null },
      refundedAmount: money(order.refundAmount),
      // taxableValue and gst are null on credit notes issued before migration 026 (T-116)
      creditNotes: creditNotes.map((c: any) => {
        const cnGst = c.gstAmount === null || c.gstAmount === undefined ? null : money(c.gstAmount);
        const cnCgst = cnGst === null ? null : money(cnGst / 2);
        return {
          number: c.number, amount: money(c.amount), reason: c.reason, issuedAt: c.issuedAt,
          taxableValue: c.taxableValue === null || c.taxableValue === undefined ? null : money(c.taxableValue),
          gst: cnGst === null ? null : { cgst: cnCgst, sgst: money(cnGst - (cnCgst ?? 0)), total: cnGst },
        };
      }),
    };
  }

  async findOrderForCaller(
    idOrToken: string,
    tokenParam?: string,
    user?: any,
  ): Promise<any> {
    const cleanIdentifier = (idOrToken || '').trim();
    const cleanToken = (tokenParam || '').trim();

    const order = await this.orderRepo.findOne({
      where: [
        { id: cleanIdentifier },
        { trackingToken: cleanIdentifier },
        ...(cleanToken ? [{ trackingToken: cleanToken }] : []),
      ],
      relations: { items: true, restaurant: true },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    // Whoever presents the private tracking token is looking at their own order, even in a browser that is also signed in to a console
    // (an owner trying their own QR code, a cook of another restaurant having dinner): they get the guest's view, not a refusal.
    const isTokenMatch = sameSecret(cleanIdentifier, order.trackingToken) || sameSecret(cleanToken, order.trackingToken);

    // 1. Authenticated Staff Access
    if (user && !isTokenMatch) {
      const isPlatformAdmin =
        user.isPlatformAdmin === true || user.role === StaffRole.PLATFORM_SUPER_ADMIN;
      if (isPlatformAdmin) {
        assertPlatformMerchantAccess(user, 'GET');
        return order;
      }
      if (user.restaurantId && user.restaurantId === order.restaurantId) {
        return order;
      }
      if (user.role === StaffRole.SUPER_OWNER && user.organizationId) {
        const rest = await this.restaurantRepo.findOne({ where: { id: order.restaurantId } });
        if (rest && rest.organizationId === user.organizationId) {
          return order;
        }
      }
      throw new ForbiddenException('Access denied: Unauthorized for this restaurant');
    }

    // 2. Unauthenticated Diner Tracking Access:
    // Requires exact match with high-entropy tracking token to prevent sequential/enumerable order scraping.
    if (!isTokenMatch) {
      // Non-disclosing 404 to block order enumeration attacks
      throw new NotFoundException('Order not found');
    }

    // Restricted diner-facing projection
    const online = order.paymentStatus === PaymentStatus.PENDING && order.orderStatus !== OrderStatus.CANCELLED && order.restaurant ? await onlineOffered(this.dataSource, order.restaurant) : false;
    return this.getPublicTrackingProjection(order, order.restaurant, online);
  }

  getPublicTrackingProjection(order: Order, outlet?: Restaurant | null, onlineAvailable = false) {
    return {
      /** True while the guest can still pay this order online (the outlet takes online payment and the order is unpaid and open). */
      onlinePayment: { available: onlineAvailable },
      /**
       * Where a guest may pay by UPI: THIS outlet's own owner-confirmed ID, or null. There is no default and no fallback, so a screen
       * that gets null must show no UPI payment option at all. The guest paying does NOT make the order paid: staff confirm receipt.
       */
      payee: outlet && upiOffered(outlet) && order.paymentStatus === PaymentStatus.PENDING && order.orderStatus !== OrderStatus.CANCELLED
        ? { vpa: outlet.upiVpa, name: outlet.name }
        : null,
      id: order.id,
      trackingToken: order.trackingToken,
      orderType: order.orderType,
      tableNumber: order.tableNumber,
      customerName: order.customerName,
      deliveryAddress: order.deliveryAddress,
      deliveryInstructions: order.deliveryInstructions,
      deliveryFee: order.deliveryFee,
      dispatchedAt: order.dispatchedAt,
      deliveredAt: order.deliveredAt,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      subtotal: order.subtotal,
      gstAmount: order.gstAmount,
      serviceChargeAmount: order.serviceChargeAmount,
      /** The guest chose the optional service charge; serviceChargeOffered is the rate they can add or remove while the bill is unpaid */
      serviceChargeIncluded: serviceChargeIncluded(order),
      serviceChargeOffered: offeredServiceRate(order, outlet?.serviceChargePercentage),
      serviceChargeChangeable: OrdersService.serviceChargeChangeable(order),
      totalAmount: order.totalAmount,
      cancellationReason: order.cancellationReason,
      refundAmount: order.refundAmount,
      createdAt: order.createdAt,
      preparingAt: order.preparingAt,
      readyAt: order.readyAt,
      settledAt: order.settledAt,
      feedback: order.feedback,
      items: (order.items || []).map((item) => ({
        name: item.name,
        quantity: item.quantity,
        price: item.price,
        selectedModifiers: item.selectedModifiers,
        notes: item.notes,
      })),
    };
  }

  /** Diner review. The caller must present the order's private tracking token (the same secret that opens the tracker). */
  async submitFeedback(
    id: string,
    dto: { rating: number; tags?: string[]; comment?: string },
    token?: string,
    expectedRestaurantId?: string,
  ): Promise<Order> {
    const order = await this.findOne(id);
    const given = String(token || '').trim();
    if (!sameSecret(given, order.trackingToken) || (expectedRestaurantId && order.restaurantId !== expectedRestaurantId)) {
      throw new NotFoundException('Order not found'); // non-disclosing
    }
    if (order.orderStatus === OrderStatus.CANCELLED) {
      throw new BadRequestException('Cancelled orders cannot be reviewed');
    }
    const rating = Number(dto.rating);
    if (!Number.isFinite(rating)) throw new BadRequestException('A rating from 1 to 5 is required');
    order.feedback = {
      rating: Math.min(5, Math.max(1, Math.round(rating))),
      tags: Array.isArray(dto.tags) ? dto.tags.filter((t) => typeof t === 'string').slice(0, 8).map((t) => t.slice(0, 40)) : [],
      comment: typeof dto.comment === 'string' && dto.comment ? dto.comment.slice(0, 500) : undefined,
      submittedAt: new Date().toISOString(),
    };
    // Only the review column: saving the whole order would write back the status and payment read above, undoing a payment or a kitchen
    // update that landed in between (the guest is asked for a review at the very moment the bill is paid)
    await this.orderRepo.update({ id: order.id }, { feedback: order.feedback });
    return order;
  }

  async updateStatus(
    id: string,
    status: OrderStatus,
    authorizedRestaurantId?: string,
    staffUser?: any,
  ): Promise<Order> {
    const order = await this.findOne(id);
    if (authorizedRestaurantId && order.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Order does not belong to authorized restaurant');
    }

    this.assertForwardTransition(order, status, staffUser); // fast fail before taking a lock

    // Decide and write on the LOCKED row (two taps, two devices): the second request sees the first's result, and the audit record
    // commits with the change.
    let previousStatus = order.orderStatus;
    const saved = await this.orderRepo.manager.transaction(async (em) => {
      const locked = await this.lockOrder(em, order.id);
      this.assertForwardTransition(locked, status, staffUser);
      previousStatus = locked.orderStatus;
      locked.orderStatus = status;
      const now = new Date();
      if (status === OrderStatus.PREPARING && !locked.preparingAt) {
        locked.preparingAt = now;
      } else if (status === OrderStatus.READY && !locked.readyAt) {
        locked.readyAt = now;
      } else if (status === OrderStatus.DISPATCHED) {
        locked.dispatchedAt = now;
        locked.dispatchedByStaffId = staffUser?.id || null;
      } else if (status === OrderStatus.COMPLETED) {
        locked.completedAt = now;
        if (locked.orderType === OrderType.DELIVERY) {
          locked.deliveredAt = now;
        }
      }
      const persisted = await em.getRepository(Order).save(locked);
      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: AuditAction.ORDER_STATUS_CHANGED,
        staffId: staffUser?.id || null,
        staffName: staffUser?.name || null,
        staffRole: staffUser?.role || null,
        metadata: { previousStatus, newStatus: status },
      }, em);
      return persisted;
    });

    // Synchronize table status
    let restaurantSlug: string | undefined = order.restaurant?.slug;
    if (!restaurantSlug && order.restaurantId) {
      const rest = await this.restaurantRepo.findOne({ where: { id: order.restaurantId } });
      restaurantSlug = rest?.slug;
    }
    await this.syncTableStatus(saved, restaurantSlug);

    // Notify rooms
    this.eventsGateway.emitOrderStatus(id, status, { ...saved, restaurant: { slug: restaurantSlug } }, restaurantSlug);

    return saved;
  }

  /** The forward lifecycle and who may move it, checked against the order's current state. */
  private assertForwardTransition(order: Order, status: OrderStatus, staffUser?: any): void {
    // Completed and Cancelled orders are terminal
    if (order.orderStatus === OrderStatus.COMPLETED) {
      throw new BadRequestException('Cannot update status of COMPLETED order. Completed orders are immutable.');
    }
    if (order.orderStatus === OrderStatus.CANCELLED) {
      throw new BadRequestException('Cannot update status of CANCELLED order.');
    }
    if (status === OrderStatus.CANCELLED) {
      throw new BadRequestException('Use the POST /orders/:id/cancel endpoint with a mandatory cancellation reason.');
    }

    // Permitted forward progression based on orderType
    let isPermitted = false;
    if (order.orderStatus === OrderStatus.RECEIVED && status === OrderStatus.PREPARING) {
      isPermitted = true;
    } else if (order.orderStatus === OrderStatus.PREPARING && status === OrderStatus.READY) {
      isPermitted = true;
    } else if (order.orderType === OrderType.DELIVERY) {
      if (order.orderStatus === OrderStatus.READY && status === OrderStatus.DISPATCHED) {
        isPermitted = true;
      } else if (order.orderStatus === OrderStatus.DISPATCHED && status === OrderStatus.COMPLETED) {
        isPermitted = true;
      }
    } else {
      // DINE_IN and TAKEAWAY transition directly from READY to COMPLETED
      if (order.orderStatus === OrderStatus.READY && status === OrderStatus.COMPLETED) {
        isPermitted = true;
      }
    }

    if (!isPermitted) {
      throw new BadRequestException(
        `Invalid forward order status transition from ${order.orderStatus} to ${status} for order type ${order.orderType}. For ticket regressions, use the regress-status endpoint with a reason.`,
      );
    }

    // Role-based transition enforcement
    if (staffUser?.role) {
      if (status === OrderStatus.PREPARING || status === OrderStatus.READY) {
        if (![StaffRole.CHEF, StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
          throw new ForbiddenException(`Role ${staffUser.role} is not authorized to advance kitchen orders to ${status}`);
        }
      } else if (status === OrderStatus.DISPATCHED) {
        if (![StaffRole.STEWARD, StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
          throw new ForbiddenException(`Role ${staffUser.role} is not authorized to dispatch orders`);
        }
      } else if (status === OrderStatus.COMPLETED) {
        if (![StaffRole.STEWARD, StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
          throw new ForbiddenException(`Role ${staffUser.role} is not authorized to mark orders as ${status}`);
        }
      }
    }

  }

  async regressStatus(
    id: string,
    dto: RegressOrderStatusDto,
    authorizedRestaurantId?: string,
    staffUser?: any,
  ): Promise<Order> {
    const order = await this.findOne(id);
    if (authorizedRestaurantId && order.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Order does not belong to authorized restaurant');
    }

    if (order.orderStatus === OrderStatus.COMPLETED) {
      throw new BadRequestException('COMPLETED orders cannot be regressed.');
    }
    if (order.orderStatus === OrderStatus.CANCELLED) {
      throw new BadRequestException('CANCELLED orders cannot be regressed.');
    }

    // Rule 4: Authorized chef and manager regressions
    let isRegressionValid = false;
    if (order.orderStatus === OrderStatus.READY && dto.targetStatus === OrderStatus.PREPARING) {
      isRegressionValid = true;
    } else if (order.orderStatus === OrderStatus.PREPARING && dto.targetStatus === OrderStatus.RECEIVED) {
      isRegressionValid = true;
    } else if (order.orderStatus === OrderStatus.DISPATCHED && dto.targetStatus === OrderStatus.READY) {
      // Regressing from DISPATCHED to READY requires manager role
      if (staffUser?.role && ![StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
        throw new ForbiddenException('Only managers and owners can regress dispatched orders back to ready status.');
      }
      isRegressionValid = true;
    }

    if (!isRegressionValid) {
      throw new BadRequestException(
        `Invalid regression from ${order.orderStatus} to ${dto.targetStatus}.`,
      );
    }

    // Write on the LOCKED row and only if nobody moved the ticket in the meantime; the audit record commits with the change
    const previousStatus = order.orderStatus;
    const saved = await this.orderRepo.manager.transaction(async (em) => {
      const locked = await this.lockOrder(em, order.id);
      if (locked.orderStatus !== previousStatus) {
        throw new ConflictException(`This order just moved to ${locked.orderStatus}. Refresh and try again.`);
      }
      locked.orderStatus = dto.targetStatus;
      const persisted = await em.getRepository(Order).save(locked);
      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: AuditAction.ORDER_STAGE_REGRESSED,
        staffId: staffUser?.id || null,
        staffName: staffUser?.name || null,
        staffRole: staffUser?.role || null,
        reason: dto.reason.trim(),
        metadata: { previousStatus, newStatus: dto.targetStatus },
      }, em);
      return persisted;
    });

    let restaurantSlug: string | undefined = order.restaurant?.slug;
    if (!restaurantSlug && order.restaurantId) {
      const rest = await this.restaurantRepo.findOne({ where: { id: order.restaurantId } });
      restaurantSlug = rest?.slug;
    }
    await this.syncTableStatus(saved, restaurantSlug);

    this.eventsGateway.emitOrderStatus(id, dto.targetStatus, { ...saved, restaurant: { slug: restaurantSlug } }, restaurantSlug);

    return saved;
  }

  async cancelOrder(
    id: string,
    dto: CancelOrderDto,
    authorizedRestaurantId?: string,
    staffUser?: any,
  ): Promise<Order> {
    const order = await this.findOne(id);
    if (authorizedRestaurantId && order.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Order does not belong to authorized restaurant');
    }

    if (order.orderStatus === OrderStatus.COMPLETED) {
      throw new BadRequestException('COMPLETED orders cannot be cancelled. Use the refund workflow for post-service corrections.');
    }
    if (order.orderStatus === OrderStatus.CANCELLED) {
      throw new BadRequestException('Order is already cancelled.');
    }

    // Rule 4: Cancelling in PREPARING or READY requires manager/owner authorization
    if (order.orderStatus === OrderStatus.PREPARING || order.orderStatus === OrderStatus.READY) {
      if (staffUser?.role && ![StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
        throw new ForbiddenException('Cancelling an order in PREPARING or READY stage requires manager or owner authorization.');
      }
    }

    const fullReason = dto.notes ? `${dto.reason.trim()} - ${dto.notes.trim()}` : dto.reason.trim();
    let previousStatus = order.orderStatus;

    // The order change and its audit records are ONE transaction decided on the LOCKED row: a cancellation racing a payment
    // (or a second cancel) sees the other's result, and can never exist without its record.
    const saved = await this.orderRepo.manager.transaction(async (em) => {
      const locked = await this.lockOrder(em, order.id);
      if (locked.orderStatus === OrderStatus.COMPLETED) {
        throw new BadRequestException('COMPLETED orders cannot be cancelled. Use the refund workflow for post-service corrections.');
      }
      if (locked.orderStatus === OrderStatus.CANCELLED) {
        throw new BadRequestException('Order is already cancelled.');
      }
      // Rule 4: Cancelling in PREPARING or READY requires manager/owner authorization
      if (locked.orderStatus === OrderStatus.PREPARING || locked.orderStatus === OrderStatus.READY) {
        if (staffUser?.role && ![StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
          throw new ForbiddenException('Cancelling an order in PREPARING or READY stage requires manager or owner authorization.');
        }
      }
      // Cancelling a PAID bill starts a refund, so it needs the same people who can refund (T-090)
      if (locked.paymentStatus === PaymentStatus.PAID && staffUser?.role
        && ![StaffRole.STORE_MANAGER, StaffRole.SUPER_OWNER, StaffRole.PLATFORM_SUPER_ADMIN].includes(staffUser.role)) {
        throw new ForbiddenException('This bill is already paid, so cancelling it starts a refund. Ask a manager or the owner to cancel it.');
      }
      previousStatus = locked.orderStatus;
      const previousPaymentStatus = locked.paymentStatus;

      locked.orderStatus = OrderStatus.CANCELLED;
      locked.cancellationReason = fullReason;
      locked.cancelledAt = new Date();
      locked.cancelledByStaffId = staffUser?.id || null;
      // Rule 2: Paid order cancellation creates a refund request (REFUND_PENDING)
      if (locked.paymentStatus === PaymentStatus.PAID) {
        locked.paymentStatus = PaymentStatus.REFUND_PENDING;
      } else if (locked.paymentStatus === PaymentStatus.PENDING) {
        locked.paymentStatus = PaymentStatus.FAILED;
      }

      const persisted = await em.getRepository(Order).save(locked);
      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: AuditAction.ORDER_CANCELLED,
        staffId: staffUser?.id || null,
        staffName: staffUser?.name || null,
        staffRole: staffUser?.role || null,
        staffEmail: staffUser?.email || null,
        reason: fullReason,
        metadata: {
          previousStatus,
          newStatus: OrderStatus.CANCELLED,
          previousPaymentStatus,
          newPaymentStatus: persisted.paymentStatus,
          totalAmount: persisted.totalAmount,
        },
      }, em);
      if (previousPaymentStatus === PaymentStatus.PAID) {
        await this.auditService.record({
          restaurantId: locked.restaurantId,
          entityType: 'ORDER',
          entityId: locked.id,
          action: AuditAction.ORDER_REFUND_REQUESTED,
          staffId: staffUser?.id || null,
          staffName: staffUser?.name || null,
          staffRole: staffUser?.role || null,
          staffEmail: staffUser?.email || null,
          reason: `Auto refund request generated from order cancellation: ${fullReason}`,
          metadata: { refundableAmount: persisted.totalAmount },
        }, em);
      }
      // Reverse stock exactly once if an order is cancelled before PREPARING, in the SAME transaction as the cancellation.
      // After PREPARING begins, NO automatic stock restoration is permitted.
      if (previousStatus === OrderStatus.RECEIVED && this.inventoryService) {
        await this.inventoryService.reverseInventoryForCancelledOrder(
          locked.restaurantId,
          locked.id,
          staffUser,
          fullReason,
          em,
        );
      }
      return persisted;
    });
    if (previousStatus === OrderStatus.RECEIVED && this.inventoryService) {
      await this.inventoryService.syncDishAvailability(order.restaurantId).catch(() => undefined);
    }

    let restaurantSlug: string | undefined = order.restaurant?.slug;
    if (!restaurantSlug && order.restaurantId) {
      const rest = await this.restaurantRepo.findOne({ where: { id: order.restaurantId } });
      restaurantSlug = rest?.slug;
    }
    await this.syncTableStatus(saved, restaurantSlug);

    this.eventsGateway.emitOrderStatus(id, OrderStatus.CANCELLED, { ...saved, restaurant: { slug: restaurantSlug } }, restaurantSlug);

    return saved;
  }

  async editItems(
    id: string,
    dto: EditOrderItemsDto,
    authorizedRestaurantId?: string,
    staffUser?: any,
  ): Promise<Order> {
    const order = await this.findOne(id);
    if (authorizedRestaurantId && order.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Order does not belong to authorized restaurant');
    }

    // A paid bill has a legal number and a tax amount: it must not change. Cancel it (which starts a refund and a credit note)
    // and place a new order, or add the extra items as a separate order.
    if (order.paymentStatus === PaymentStatus.PAID || order.billNumber) {
      throw new BadRequestException('This bill is already paid and numbered, so its items cannot be changed. Cancel it for a refund and place a new order, or add the extra items as a separate order.');
    }

    // Rule 1: Option A (Conservative): Staff can only edit items while order is in RECEIVED stage
    if (order.orderStatus === OrderStatus.PREPARING) {
      throw new BadRequestException(
        'Order items are locked once preparation has begun. Additional items must be placed as a separate linked add-on order.',
      );
    }
    if (order.orderStatus !== OrderStatus.RECEIVED) {
      throw new BadRequestException(`Order items cannot be edited while order is in ${order.orderStatus} status.`);
    }

    let lockedSlug: string | undefined;
    // Decided BEFORE the transaction so nothing inside it needs a second pool connection (T-074)
    const adjustStock = this.inventoryService ? await this.inventoryService.isInventoryEntitled(order.restaurantId) : false;
    const updatedOrder = await this.dataSource.transaction(async (manager) => {
      // Decide on the LOCKED row: an edit racing a payment, a status change or another edit sees the other's result
      const locked = await this.lockOrder(manager, order.id);
      lockedSlug = locked.restaurant?.slug;
      if (locked.paymentStatus === PaymentStatus.PAID || locked.billNumber) {
        throw new BadRequestException('This bill is already paid and numbered, so its items cannot be changed. Cancel it for a refund and place a new order, or add the extra items as a separate order.');
      }
      if (locked.orderStatus !== OrderStatus.RECEIVED) {
        throw new BadRequestException(`Order items cannot be edited while order is in ${locked.orderStatus} status.`);
      }

      // A dish that sold out after it was ordered may stay on the order at up to its original quantity; nothing new can be added
      const alreadyOrdered = new Map<string, number>();
      for (const i of locked.items || []) {
        if (i.menuItemId) alreadyOrdered.set(i.menuItemId, (alreadyOrdered.get(i.menuItemId) || 0) + Number(i.quantity));
      }
      // Same pricing rules as guest ordering: unknown add-ons are refused, never priced from the request (T-006)
      const { orderItems: newItems, subtotalPaise } = await this.priceLines(
        { id: locked.restaurantId, name: locked.restaurant?.name }, dto.items, alreadyOrdered, manager);
      for (const i of newItems) i.orderId = locked.id;

      // Snapshot previous items for exact delta inventory adjustment
      const previousOrderItems = (locked.items || []).map((i) => ({
        menuItemId: i.menuItemId || '',
        quantity: i.quantity,
        name: i.name,
      }));

      // GST at the outlet's current rate (the bill is not issued yet); the service charge keeps the rate the order was placed with
      const restaurant = await manager.findOne(Restaurant, { where: { id: locked.restaurantId } });
      // A staff edit cannot take a delivery order below the outlet's delivery minimum either (T-080)
      if (locked.orderType === OrderType.DELIVERY) {
        const minPaise = toPaise(resolveOperations(restaurant?.operations).delivery.minOrderRupees, 'The minimum delivery order');
        if (subtotalPaise < minPaise) {
          throw new BadRequestException(`This delivery order would fall below the minimum of ₹${fromPaise(minPaise).toFixed(2)}. Keep more items, or change it to takeaway.`);
        }
      }
      // The stored rate (T-081), and only when the guest chose the service charge; older orders fall back to the rate implied by
      // their amounts
      const serviceRatePct = appliedServiceRate(locked, restaurant?.serviceChargePercentage);
      // The order's own GST rate (T-117); older orders without one use the outlet's current rate, as before
      const gstRatePct = locked.gstPercent !== null && locked.gstPercent !== undefined ? Number(locked.gstPercent) : (restaurant?.gstPercentage ?? 5);
      const totals = computeTotals(
        subtotalPaise,
        gstRatePct,
        serviceRatePct,
        Math.round(Number(locked.deliveryFee || 0) * 100),
        locked.gstOnCharges === true, // an order billed before GST on charges keeps its own rule (T-097)
      );

      const previousSubtotal = locked.subtotal;
      const previousTotal = locked.totalAmount;
      const previousItemsCount = locked.items?.length || 0;

      // Adjust inventory by quantity difference only, inside this transaction (no duplicate deductions or ghost balances)
      if (this.inventoryService && adjustStock) {
        await this.inventoryService.adjustInventoryForOrderEdit(
          locked.restaurantId,
          locked.id,
          previousOrderItems,
          newItems.map((i) => ({ menuItemId: i.menuItemId!, quantity: i.quantity, name: i.name })),
          staffUser,
          manager,
        );
      }

      await manager.delete(OrderItem, { orderId: locked.id });
      await manager.save(OrderItem, newItems);

      locked.subtotal = totals.subtotal;
      locked.gstAmount = totals.gstAmount;
      locked.serviceChargeAmount = totals.serviceChargeAmount;
      locked.totalAmount = totals.totalAmount;
      locked.items = newItems;

      const persisted = await manager.save(Order, locked);

      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: AuditAction.ORDER_ITEMS_EDITED,
        staffId: staffUser?.id || null,
        staffName: staffUser?.name || null,
        staffRole: staffUser?.role || null,
        reason: 'Items and quantities updated by staff during RECEIVED stage',
        metadata: {
          previousSubtotal,
          newSubtotal: totals.subtotal,
          previousTotal,
          newTotal: totals.totalAmount,
          previousItemsCount,
          newItemsCount: newItems.length,
        },
      }, manager);
      return persisted;
    }).catch((err) => {
      if (err instanceof InsufficientStockException) {
        throw new BadRequestException(`Not enough stock: ${err.message}`);
      }
      throw err;
    });

    if (this.inventoryService) await this.inventoryService.syncDishAvailability(order.restaurantId).catch(() => undefined);
    this.eventsGateway.emitOrderUpdated(order.id, updatedOrder, lockedSlug);
    return updatedOrder;
  }

  /**
   * A bill can be refunded after a cancellation (REFUND_PENDING), after an earlier part refund, or, once it is SERVED (COMPLETED),
   * straight from PAID, e.g. a part refund for a cold dish (T-089): a served order cannot be cancelled, so this is its only refund
   * route. A paid order that is not served yet is still refunded by cancelling it. Who may refund is decided by the controller
   * (owner or manager), and every refund gets a credit note against the bill.
   */
  private static canRefund(o: { paymentStatus: string; orderStatus: string }): boolean {
    if (o.paymentStatus === PaymentStatus.REFUND_PENDING || o.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED) return true;
    return o.paymentStatus === PaymentStatus.PAID && o.orderStatus === OrderStatus.COMPLETED;
  }

  /**
   * A Razorpay refund waits for Razorpay while its transaction (and database connection) is open. At most this many at a time, so a slow
   * gateway or a burst of refunds can never take the whole connection pool and stop ordering for everybody.
   */
  private razorpaySlots = 3;
  private readonly razorpayQueue: Array<() => void> = [];
  private async withRazorpaySlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.razorpaySlots > 0) this.razorpaySlots--;
    else await new Promise<void>((resolve) => this.razorpayQueue.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.razorpayQueue.shift();
      if (next) next();
      else this.razorpaySlots++;
    }
  }

  async processRefund(
    id: string,
    dto: ProcessRefundDto,
    authorizedRestaurantId?: string,
    staffUser?: any,
  ): Promise<Order> {
    const order = await this.findOne(id);
    if (authorizedRestaurantId && order.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Order does not belong to authorized restaurant');
    }
    // The Razorpay refund id is the RESULT of a RAZORPAY refund, not part of the request, so it stays out of the hash (a retry must match).
    const requestHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ m: dto.refundMethod, a: dto.amount ?? null, r: String(dto.reason || '').trim(), p: dto.refundMethod === 'RAZORPAY' ? '' : String(dto.providerReference || '').trim() }))
      .digest('hex');

    if (dto.refundMethod === 'RAZORPAY' && !this.onlinePayments) throw new BadRequestException('Refunding through Razorpay is not available.');

    // ONE transaction: lock the order, claim the idempotency key in the database, re-check the refundable amount on the locked row,
    // issue the credit note, update the order and write the audit record. Two simultaneous requests are serialised by the lock, and the
    // UNIQUE (order_id, idempotency_key) constraint makes "one refund per key" a database fact. A rolled-back request leaves no credit note
    // number, no refund row and no audit record behind.
    let replayed = false;
    const settle = () => this.orderRepo.manager.transaction(async (em) => {
      const locked = await this.lockOrder(em, order.id);

      // Idempotent replay: the key was already used on this order
      const prior = (await em.query('SELECT request_hash FROM order_refunds WHERE order_id = $1 AND idempotency_key = $2', [locked.id, dto.idempotencyKey]))[0];
      if (prior) {
        if (prior.request_hash !== requestHash) {
          throw new ConflictException({
            message: 'This refund key was already used for a different refund (amount, method or reason). Use a new request to refund again.',
            code: 'IDEMPOTENCY_KEY_REUSED',
          });
        }
        replayed = true;
        return locked; // same key, same refund: the original result, nothing new happens
      }

      if (locked.paymentStatus === PaymentStatus.REFUNDED) {
        throw new BadRequestException('Order is already fully refunded.');
      }
      if (!OrdersService.canRefund(locked)) {
        throw new BadRequestException(
          `Cannot process refund for order with payment status ${locked.paymentStatus}. A paid order is refunded by cancelling it, or directly once it has been served.`,
        );
      }

      const currentRefunded = Number(locked.refundAmount || 0);
      const maxRefundable = Math.max(0, Math.round((Number(locked.totalAmount) - currentRefunded) * 100) / 100);
      const refundAmount = dto.amount !== undefined ? Math.round(Number(dto.amount) * 100) / 100 : maxRefundable;
      if (refundAmount <= 0) {
        throw new BadRequestException('Refund amount must be greater than zero.');
      }
      if (refundAmount > maxRefundable) {
        throw new BadRequestException(
          `Requested refund amount ₹${refundAmount.toFixed(2)} exceeds maximum refundable amount of ₹${maxRefundable.toFixed(2)}.`,
        );
      }

      // Send an online payment back through the restaurant's own Razorpay account. Done while the order is LOCKED: a cash refund (or another
      // Razorpay refund) of the same money waits, then sees this one, so the guest can never be paid back twice. If anything after this fails,
      // nothing is recorded on the order, and the next attempt picks up the refund Razorpay already made (see refundForOrder).
      let providerReference = dto.providerReference || null;
      if (dto.refundMethod === 'RAZORPAY') providerReference = await this.onlinePayments!.refundForOrder(locked.id, refundAmount, dto.idempotencyKey);

      // Claim the key (a concurrent duplicate cannot get past the lock above, and the constraint is the second line of defence)
      const claimed = await em.query(
        `INSERT INTO order_refunds (order_id, restaurant_id, idempotency_key, request_hash, method, amount, reason, provider_reference, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (order_id, idempotency_key) DO NOTHING RETURNING id`,
        [locked.id, locked.restaurantId, dto.idempotencyKey, requestHash, dto.refundMethod, refundAmount, dto.reason, providerReference, staffUser?.id || null],
      );
      if (!claimed.length) return locked; // lost a race that the lock should have prevented: the winner's result stands

      const nextTotalRefunded = Math.round((currentRefunded + refundAmount) * 100) / 100;
      locked.refundAmount = nextTotalRefunded;
      locked.refundReason = dto.reason;
      locked.refundedAt = new Date();
      locked.refundedByStaffId = staffUser?.id || null;
      locked.paymentStatus = nextTotalRefunded >= Number(locked.totalAmount) ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;

      // Money going back needs a credit note that refers to the original bill (CGST Rule 53), numbered in its own series
      // The credit note records the taxable value and GST it reverses, its share of the bill (T-116)
      const creditTax = taxSplitForCredit(locked, currentRefunded, refundAmount);
      const creditNoteNumber = await issueCreditNote(em, locked, refundAmount, dto.reason, staffUser, undefined, creditTax);
      await em.query('UPDATE order_refunds SET credit_note_number = $1 WHERE id = $2', [creditNoteNumber, claimed[0].id]);
      const persisted = await em.getRepository(Order).save(locked);
      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: AuditAction.ORDER_REFUND_SETTLED,
        staffId: staffUser?.id || null,
        staffName: staffUser?.name || null,
        staffRole: staffUser?.role || null,
        staffEmail: staffUser?.email || null,
        reason: dto.reason,
        metadata: {
          idempotencyKey: dto.idempotencyKey,
          creditNoteNumber,
          billNumber: locked.billNumber,
          refundMethod: dto.refundMethod,
          refundAmount,
          totalRefunded: nextTotalRefunded,
          providerReference,
          finalPaymentStatus: persisted.paymentStatus,
        },
      }, em);
      return persisted;
    });
    const refunded = dto.refundMethod === 'RAZORPAY' ? await this.withRazorpaySlot(settle) : await settle();
    // Other screens of the outlet (and the guest's) must not go on offering a refund that has been made
    if (!replayed) this.eventsGateway.emitOrderUpdated(refunded.id, refunded, refunded.restaurant?.slug ?? order.restaurant?.slug);
    return refunded;
  }

  /**
   * Take a row lock on the order for the rest of the transaction and return its CURRENT committed state (with items and outlet).
   * Every money or lifecycle decision is made on this row, after the lock, so two simultaneous requests (two cashiers, a double tap,
   * a retry) are serialised and the second one sees what the first did. FOR NO KEY UPDATE is the same mode Phase 1 uses elsewhere:
   * it does not block foreign-key checks from related inserts. (TypeORM's version column does not reject a stale save by itself.)
   */
  private async lockOrder(em: EntityManager, id: string): Promise<Order> {
    await em.query('SELECT 1 FROM orders WHERE id = $1 FOR NO KEY UPDATE', [id]);
    const locked = await em.getRepository(Order).findOne({ where: { id }, relations: { items: true, restaurant: true } });
    if (!locked) throw new NotFoundException(`Order '${id}' not found`);
    return locked;
  }

  /** The optional service charge can be added or removed only while nothing has been paid or numbered and the order is open. */
  static serviceChargeChangeable(o: { paymentStatus?: string | null; orderStatus?: string | null; billNumber?: string | null }): boolean {
    return o.paymentStatus === PaymentStatus.PENDING && o.orderStatus !== OrderStatus.CANCELLED && !o.billNumber;
  }

  /** Staff roles that may add or remove the service charge at billing. The kitchen role never touches money. */
  static readonly SERVICE_CHARGE_ROLES: string[] = [StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.STEWARD, StaffRole.CASHIER];

  /**
   * Add or remove the optional service charge on an unpaid order (CCPA guidelines, 4 July 2022: it is voluntary and at the guest's
   * discretion). Allowed for the guest holding the tracking token and for the outlet's billing staff. The server re-prices the bill:
   * same items, the rate the order was offered, the order's own GST rate and GST rule. A paid or numbered bill never changes: a guest
   * who paid a charge they did not want is refunded through a credit note instead.
   */
  async setServiceCharge(idOrToken: string, include: boolean, token?: string, user?: any): Promise<any> {
    if (typeof include !== 'boolean') throw new BadRequestException('Say whether the service charge is included (true or false).');
    // The guest's own screen always sends the tracking token: a console session in the same browser does not make it a staff change
    if (user && token && (await this.orderRepo.findOne({ where: { trackingToken: token } }))) user = undefined;
    if (user) {
      const isPlatformAdmin = user.isPlatformAdmin === true || user.role === StaffRole.PLATFORM_SUPER_ADMIN;
      if (isPlatformAdmin || !OrdersService.SERVICE_CHARGE_ROLES.includes(user.role)) {
        throw new ForbiddenException('Only the outlet\'s billing staff can change the service charge on a bill.');
      }
    }
    // Same access rules as reading the order: outlet staff, or the guest with the private tracking token
    const authorised: any = await this.findOrderForCaller(idOrToken, token, user);
    const orderId: string = authorised.id;
    const byGuest = !user;

    let changed = false;
    let slug: string | undefined;
    const saved = await this.dataSource.transaction(async (em) => {
      const locked = await this.lockOrder(em, orderId);
      slug = locked.restaurant?.slug;
      if (!OrdersService.serviceChargeChangeable(locked)) {
        throw new BadRequestException(
          locked.orderStatus === OrderStatus.CANCELLED
            ? 'This order is cancelled, so its bill cannot change.'
            : 'This bill is already paid or numbered, so the service charge cannot change now. A manager can refund it as a credit note.',
        );
      }
      if (serviceChargeIncluded(locked) === include) return locked; // already as asked: a double tap changes nothing

      const outlet = locked.restaurant ?? (await em.getRepository(Restaurant).findOne({ where: { id: locked.restaurantId } }));
      const rate = offeredServiceRate(locked, outlet?.serviceChargePercentage);
      if (include && rate <= 0) throw new BadRequestException('This outlet has no service charge set.');

      const subtotalPaise = Math.round(Number(locked.subtotal || 0) * 100);
      const gstRatePct = locked.gstPercent !== null && locked.gstPercent !== undefined ? Number(locked.gstPercent) : (outlet?.gstPercentage ?? 5);
      const totals = computeTotals(
        subtotalPaise,
        gstRatePct,
        include ? rate : 0,
        Math.round(Number(locked.deliveryFee || 0) * 100),
        locked.gstOnCharges === true,
      );
      const before = { serviceCharge: Number(locked.serviceChargeAmount || 0), gst: Number(locked.gstAmount || 0), total: Number(locked.totalAmount || 0) };
      locked.serviceChargeIncluded = include;
      if (include) locked.serviceChargePercent = rate;
      locked.serviceChargeAmount = totals.serviceChargeAmount;
      locked.gstAmount = totals.gstAmount;
      locked.totalAmount = totals.totalAmount;
      const persisted = await em.getRepository(Order).save(locked);
      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: include ? 'SERVICE_CHARGE_ADDED' : 'SERVICE_CHARGE_REMOVED',
        staffId: user?.id ?? null,
        staffName: byGuest ? 'Guest' : user?.name ?? null,
        staffRole: user?.role ?? null,
        reason: byGuest ? 'Guest changed the optional service charge' : 'Staff changed the optional service charge at the guest\'s request',
        metadata: {
          ratePercent: rate,
          before,
          after: { serviceCharge: totals.serviceChargeAmount, gst: totals.gstAmount, total: totals.totalAmount },
        },
      }, em);
      changed = true;
      return persisted;
    });

    if (changed) this.eventsGateway.emitOrderUpdated(saved.id, saved, slug);
    if (byGuest) {
      const online = saved.paymentStatus === PaymentStatus.PENDING && saved.restaurant ? await onlineOffered(this.dataSource, saved.restaurant) : false;
      return this.getPublicTrackingProjection(saved, saved.restaurant, online);
    }
    return saved;
  }

  /**
   * `online` is given only by the online-payments module: the captured payment that settles this bill. It is checked on the LOCKED order,
   * because the bill may have changed, or been paid at the counter, after the module looked at it. A payment that does not settle the
   * bill is refused with a ConflictException, and the module sends the money back.
   */
  async markPaid(id: string, authorizedRestaurantId?: string, actor?: any, online?: { paymentId: string; amountPaise: number }): Promise<Order> {
    const order = await this.findOne(id);
    if (authorizedRestaurantId && order.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Order does not belong to authorized restaurant');
    }

    // (for an online payment the locked order below decides: it may be the very payment that was settled before the order was cancelled)
    if (order.orderStatus === OrderStatus.CANCELLED && !online) {
      throw new BadRequestException('Cannot mark a CANCELLED order as paid.');
    }
    // Separation of duties: a steward takes orders; settling money is the cashier's, manager's or owner's job
    // unless this outlet has deliberately allowed it (Settings → Operations).
    if (actor?.role === StaffRole.STEWARD) {
      const outlet = await this.restaurantRepo.findOne({ where: { id: order.restaurantId } });
      if (!resolveOperations(outlet?.operations).stewardCanSettle) {
        throw new ForbiddenException('Settling a bill is limited to the cashier, manager or owner at this outlet.');
      }
    }
    // Everything below is decided on the order row AFTER taking its lock (see lockOrder): payment state, bill number and audit are one atomic unit
    let replay = false;
    let restaurantSlug: string | undefined = order.restaurant?.slug;
    const saved = await this.orderRepo.manager.transaction(async (em) => {
      const locked = await this.lockOrder(em, order.id);
      restaurantSlug = locked.restaurant?.slug ?? restaurantSlug;
      if (online && locked.paymentStatus !== PaymentStatus.PENDING) {
        // Razorpay's webhook and the guest's browser both report the same payment: the second report must not send the money back
        const settledByThis = await em.query(
          `SELECT 1 FROM audit_logs WHERE entity_type = 'ORDER' AND entity_id = $1 AND action = 'PAYMENT_MARKED_PAID' AND metadata->>'onlinePaymentId' = $2 LIMIT 1`,
          [locked.id, online.paymentId],
        );
        if (settledByThis.length) {
          replay = true;
          return locked;
        }
        if (locked.paymentStatus === PaymentStatus.PAID) throw new ConflictException('the order was already paid');
      }
      if (locked.orderStatus === OrderStatus.CANCELLED) {
        throw new BadRequestException('Cannot mark a CANCELLED order as paid.');
      }
      // Idempotent: a second tap, a retry or another cashier arriving second gets the first result: no new bill, no new event
      if (locked.paymentStatus === PaymentStatus.PAID) {
        replay = true;
        return locked;
      }
      if (
        locked.paymentStatus === PaymentStatus.REFUNDED ||
        locked.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED ||
        locked.paymentStatus === PaymentStatus.REFUND_PENDING
      ) {
        throw new BadRequestException('This order has already been refunded and cannot be marked as paid.');
      }
      if (online && Math.round(Number(locked.totalAmount) * 100) !== online.amountPaise) {
        throw new ConflictException('the order total changed after payment started; please pay the new total');
      }
      const previous = locked.paymentStatus;
      // The order records how it was REALLY paid: a guest who chose online but handed cash to the cashier must count as cash in the reports
      if (online) locked.paymentMethod = PaymentMethod.ONLINE;
      else if (locked.paymentMethod === PaymentMethod.ONLINE) {
        locked.paymentMethod = locked.orderType === OrderType.DELIVERY ? PaymentMethod.COD : PaymentMethod.PAY_AT_COUNTER;
      }
      locked.paymentStatus = PaymentStatus.PAID;
      locked.settledAt = new Date();
      // The legal bill number is issued with the payment, in the same transaction (see billing/document-numbers.ts)
      await issueBillNumber(em, locked, actor, locked.settledAt);
      const persisted = await em.getRepository(Order).save(locked);
      await this.auditService.record({
        restaurantId: locked.restaurantId,
        entityType: 'ORDER',
        entityId: locked.id,
        action: 'PAYMENT_MARKED_PAID',
        staffId: actor?.id,
        staffName: actor?.name,
        staffRole: actor?.role,
        staffEmail: actor?.email,
        metadata: { from: previous, method: locked.paymentMethod, amount: locked.totalAmount, billNumber: locked.billNumber, ...(online ? { onlinePaymentId: online.paymentId } : {}) },
      }, em);
      return persisted;
    });
    if (replay) return saved;

    if (!restaurantSlug && order.restaurantId) {
      const rest = await this.restaurantRepo.findOne({ where: { id: order.restaurantId } });
      restaurantSlug = rest?.slug;
    }
    await this.syncTableStatus(saved, restaurantSlug);

    this.eventsGateway.emitOrderPaid(id, { ...saved, restaurant: { slug: restaurantSlug } }, restaurantSlug);

    return saved;
  }

  private async syncTableStatus(order: Order, restaurantSlug?: string): Promise<void> {
    // If orderType is specified and not DINE_IN, it does not affect physical tables
    if (order.orderType && order.orderType !== OrderType.DINE_IN) return;
    if (!order.tableNumber) return;

    const table = await this.tableRepo.findOne({
      where: {
        restaurantId: order.restaurantId,
        tableNumber: order.tableNumber,
      },
    });

    if (!table) return;

    const allTableOrders = await this.orderRepo.find({
      where: {
        restaurantId: order.restaurantId,
        tableNumber: order.tableNumber,
        // open orders only: a busy table has thousands of closed ones, and this runs on every status change
        orderStatus: Not(In([OrderStatus.COMPLETED, OrderStatus.CANCELLED])),
      },
      loadEagerRelations: false,
    });

    const activeOrders = allTableOrders.filter(
      (o) => o.orderStatus !== OrderStatus.COMPLETED && o.orderStatus !== OrderStatus.CANCELLED,
    );

    if (activeOrders.length === 0) {
      table.status = TableStatus.VACANT;
    } else if (activeOrders.some((o) => o.orderStatus === OrderStatus.READY)) {
      const allReadyPaid = activeOrders.every((o) => o.paymentStatus === PaymentStatus.PAID);
      table.status = allReadyPaid ? TableStatus.SERVED : TableStatus.OCCUPIED;
    } else {
      table.status = TableStatus.PREPPING;
    }

    await this.tableRepo.save(table);
    if (restaurantSlug) {
      this.eventsGateway.emitTableStatus(restaurantSlug, table);
    }
  }
}
