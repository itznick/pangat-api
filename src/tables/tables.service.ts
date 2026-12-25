import { AuditService } from '../audit/audit.service.js';
import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { Table } from './entities/table.entity.js';
import { Restaurant } from '../restaurants/entities/restaurant.entity.js';
import { Order } from '../orders/entities/order.entity.js';
import { TableStatus, OrderStatus, StaffRole } from '../common/enums/index.js';
import { authoriseLimitOverride } from '../subscriptions/subscription-access.js';
import { loadCapacityContext, reserveTableCapacity } from '../subscriptions/capacity.js';
import { EventsGateway } from '../events/events.gateway.js';
import { CreateTableDto } from './dto/create-table.dto.js';
import { newTableKey, tableLink } from './table-key.js';

/** Who may see and print the QR codes. Everyone else gets the tables without their keys. */
const mayPrintQr = (actor?: { role?: string; isPlatformAdmin?: boolean } | null) =>
  Boolean(actor && (actor.isPlatformAdmin || actor.role === StaffRole.SUPER_OWNER || actor.role === StaffRole.STORE_MANAGER));

@Injectable()
export class TablesService {
  constructor(
    @InjectRepository(Table)
    private readonly tableRepo: Repository<Table>,
    @InjectRepository(Restaurant)
    private readonly restaurantRepo: Repository<Restaurant>,
    @Optional()
    private readonly dataSource?: DataSource,
    @Optional()
    private readonly auditService?: AuditService,
    @Optional()
    private readonly eventsGateway?: EventsGateway,
  ) {}

  async findAll(restaurantId?: string, restaurantSlug?: string, actor?: { role?: string; isPlatformAdmin?: boolean } | null): Promise<Table[]> {
    const outlet = restaurantId
      ? await this.restaurantRepo.findOne({ where: { id: restaurantId } })
      : restaurantSlug
        ? await this.restaurantRepo.findOne({ where: { slug: restaurantSlug } })
        : null;
    if (!outlet) return [];
    const tables = await this.tableRepo.find({ where: { restaurantId: outlet.id }, order: { tableNumber: 'ASC' } });
    if (!mayPrintQr(actor)) return tables;
    const keys = new Map((await this.tableRepo.find({ where: { restaurantId: outlet.id }, select: { id: true, qrToken: true } })).map((t) => [t.id, t.qrToken ?? null]));
    return tables.map((t) => TablesService.withQr(t, outlet.slug, keys.get(t.id) ?? null));
  }

  private static withQr(table: Table, slug: string, key: string | null): Table {
    return Object.assign(table, { qrToken: key, qrCodeUrl: tableLink(slug, table.tableNumber, key) });
  }

  /** A new QR code for one table: the printed one stops taking orders at once (the card was photographed, shared or lost). */
  async renewKey(id: string, authorizedRestaurantId?: string, actor?: any): Promise<Table> {
    const table = await this.findOne(id);
    if (authorizedRestaurantId && table.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Table does not belong to authorized restaurant');
    }
    const outlet = await this.restaurantRepo.findOne({ where: { id: table.restaurantId } });
    if (!outlet) throw new NotFoundException('Outlet not found');
    const key = newTableKey();
    await this.tableRepo.update({ id: table.id }, { qrToken: key });
    await this.auditService?.record({
      restaurantId: outlet.id, organizationId: outlet.organizationId, entityType: 'TABLE', entityId: table.id, action: 'TABLE_QR_RENEWED',
      staffId: actor?.id, staffName: actor?.name, staffRole: actor?.role, staffEmail: actor?.email, metadata: { tableNumber: table.tableNumber },
    });
    return TablesService.withQr(table, outlet.slug, key);
  }

  async findOne(id: string): Promise<Table> {
    const table = await this.tableRepo.findOne({ where: { id } });
    if (!table) {
      throw new NotFoundException(`Table with ID '${id}' not found`);
    }
    return table;
  }

  async updateStatus(id: string, status: TableStatus, authorizedRestaurantId?: string): Promise<Table> {
    const table = await this.findOne(id);
    if (authorizedRestaurantId && table.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Table does not belong to authorized restaurant');
    }
    table.status = status;
    const saved = await this.tableRepo.save(table);
    // The other floor screens of the outlet show it at once, as they do when an order changes the table
    const outlet = await this.restaurantRepo.findOne({ where: { id: table.restaurantId } });
    if (outlet) this.eventsGateway?.emitTableStatus(outlet.slug, saved);
    return saved;
  }

  async create(dto: CreateTableDto, actor?: any): Promise<Table> {
    const restaurant = await this.restaurantRepo.findOne({
      where: { id: dto.restaurantId },
    });
    if (!restaurant) {
      throw new NotFoundException(`Restaurant with ID '${dto.restaurantId}' not found`);
    }

    const cleanNum = dto.tableNumber.trim().toUpperCase();
    const existing = await this.tableRepo.findOne({
      where: {
        restaurantId: dto.restaurantId,
        tableNumber: cleanNum,
      },
    });
    if (existing) {
      throw new BadRequestException(`Table '${cleanNum}' already exists for this outlet`);
    }

    // Only a platform administrator can exceed the plan, and only with a recorded reason (refused loudly for anyone else)
    const override = authoriseLimitOverride(actor, dto.limitOverrideReason);

    const table = this.tableRepo.create({
      restaurantId: dto.restaurantId,
      tableNumber: cleanNum,
      status: TableStatus.VACANT,
      qrCodeUrl: `/r/${restaurant.slug}/t/${cleanNum}`,
    });

    // Subscription facts are read before the transaction (see loadCapacityContext): the transaction then needs only its own connection
    const ctx = this.dataSource ? await loadCapacityContext(this.dataSource, restaurant.organizationId) : null;
    return this.tableRepo.manager.transaction(async (em) => {
      // The plan limit is checked under the outlet's row lock, in the same transaction as the insert: two simultaneous
      // requests cannot both pass the count, and an outlet that is already over its limit cannot add another table
      await reserveTableCapacity(em, restaurant.id, ctx, 1, override, 'table');
      // That lock also puts two people adding the same table one behind the other: the second must see the first one's table
      if (await em.getRepository(Table).findOne({ where: { restaurantId: restaurant.id, tableNumber: cleanNum } })) {
        throw new BadRequestException(`Table '${cleanNum}' already exists for this outlet`);
      }
      const persisted = await em.getRepository(Table).save(table);
      await this.auditService?.record({
        restaurantId: restaurant.id, organizationId: restaurant.organizationId, entityType: 'TABLE', entityId: persisted.id, action: 'TABLE_ADDED',
        staffId: actor?.id, staffName: actor?.name, staffRole: actor?.role, staffEmail: actor?.email, metadata: { tableNumber: persisted.tableNumber },
      }, em);
      return TablesService.withQr(persisted, restaurant.slug, persisted.qrToken ?? null);
    });
  }

  async remove(id: string, authorizedRestaurantId?: string, actor?: any): Promise<void> {
    const table = await this.findOne(id);
    if (authorizedRestaurantId && table.restaurantId !== authorizedRestaurantId) {
      throw new ForbiddenException('Access denied: Table does not belong to authorized restaurant');
    }

    // Guard: Prevent deleting tables currently active or occupied
    if (
      table.status === TableStatus.PREPPING ||
      table.status === TableStatus.OCCUPIED ||
      table.status === TableStatus.SERVED
    ) {
      throw new BadRequestException(
        `Cannot remove table '${table.tableNumber}' while its status is ${table.status}. Clear or complete dining sessions first.`,
      );
    }

    const assertNoOpenOrders = async (orders: Pick<Repository<Order>, 'count'>) => {
      const activeOrderCount = await orders.count({
        where: {
          restaurantId: table.restaurantId,
          tableNumber: table.tableNumber,
          orderStatus: In([OrderStatus.RECEIVED, OrderStatus.PREPARING, OrderStatus.READY]),
        },
      });
      if (activeOrderCount > 0) {
        throw new BadRequestException(
          `Cannot remove table '${table.tableNumber}' while it has ${activeOrderCount} active dining order(s) in progress`,
        );
      }
    };
    if (this.dataSource) await assertNoOpenOrders(this.dataSource.getRepository(Order));

    await this.tableRepo.manager.transaction(async (em) => {
      // Decided again on the locked table: an order being placed at this moment holds it until it is saved (see OrdersService.create)
      await em.query('SELECT 1 FROM tables WHERE id = $1 FOR UPDATE', [table.id]);
      await assertNoOpenOrders(em.getRepository(Order));
      await this.auditService?.record({
        restaurantId: table.restaurantId, entityType: 'TABLE', entityId: table.id, action: 'TABLE_REMOVED',
        staffId: actor?.id, staffName: actor?.name, staffRole: actor?.role, staffEmail: actor?.email, metadata: { tableNumber: table.tableNumber },
      }, em);
      await em.getRepository(Table).remove(table);
    });
  }
}
