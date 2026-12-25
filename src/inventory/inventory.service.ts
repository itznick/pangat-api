// ─────────────────────────────────────────────────────────────────────────────
// src/inventory/inventory.service.ts
// ─────────────────────────────────────────────────────────────────────────────

import { EventsGateway } from '../events/events.gateway.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, Not, Repository } from 'typeorm';
import { createHash } from 'node:crypto';
import { InsufficientStockException } from './insufficient-stock.exception.js';
import { Ingredient } from './entities/ingredient.entity.js';
import { StockMovement } from './entities/stock-movement.entity.js';
import { Recipe } from './entities/recipe.entity.js';
import { RecipeIngredient } from './entities/recipe-ingredient.entity.js';
import { Restaurant } from '../restaurants/entities/restaurant.entity.js';
import { MenuItem } from '../menu/entities/menu-item.entity.js';
import { AuditService } from '../audit/audit.service.js';
import { CreateIngredientDto } from './dto/create-ingredient.dto.js';
import { UpdateIngredientDto } from './dto/update-ingredient.dto.js';
import { AdjustStockDto } from './dto/adjust-stock.dto.js';
import { ReceiveStockDto } from './dto/receive-stock.dto.js';
import { StockMovementQueryDto } from './dto/stock-movement-query.dto.js';
import { CreateRecipeDto } from './dto/create-recipe.dto.js';
import { AuditAction, StockMovementType, UnitOfMeasure } from '../common/enums/index.js';
import { decideFeature, getOrgAccess } from '../subscriptions/subscription-access.js';

/** (old qty x old cost + new qty x new cost) / total qty, to the paisa (the column keeps 2 decimals). With nothing on hand (or no old cost) the new price stands. */
export function weightedAverageCost(onHandQty: number, onHandCost: number, receivedQty: number, receivedCost: number): number {
  if (!(onHandQty > 0) || !(onHandCost > 0)) return receivedCost;
  if (!(receivedQty > 0)) return onHandCost;
  return Math.round(((onHandQty * onHandCost + receivedQty * receivedCost) / (onHandQty + receivedQty)) * 100) / 100;
}

/** The ledger keeps 255 characters of text: a long dish list or note is shortened, it must never make the stock change (or the order) fail. */
const ledgerText = (text: string): string => (text.length > 255 ? `${text.slice(0, 254)}…` : text);

/** A client's idempotency key, scoped so that the same key used by another outlet or for another item is never "replayed" here (T-062). */
const scopedKey = (prefix: string, key: string, ...scope: string[]): string =>
  `${prefix}-${createHash('sha256').update([...scope, key.trim()].join('|')).digest('hex').slice(0, 48)}`;

/** Duck-typed so test doubles of the manager count too. */
function isEntityManager(v: unknown): v is EntityManager {
  return Boolean(v) && typeof (v as any).query === 'function' && typeof (v as any).getRepository === 'function';
}

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    @InjectRepository(Ingredient)
    private readonly ingredientRepo: Repository<Ingredient>,
    @InjectRepository(StockMovement)
    private readonly stockMovementRepo: Repository<StockMovement>,
    @InjectRepository(Recipe)
    private readonly recipeRepo: Repository<Recipe>,
    @InjectRepository(RecipeIngredient)
    private readonly recipeIngredientRepo: Repository<RecipeIngredient>,
    @InjectRepository(Restaurant)
    private readonly restaurantRepo: Repository<Restaurant>,
    @InjectRepository(MenuItem)
    private readonly menuItemRepo: Repository<MenuItem>,
    private readonly auditService: AuditService,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly eventsGateway?: EventsGateway,
  ) {}

  /**
   * Create an ingredient with optional opening stock in a single transaction.
   */
  async createIngredient(...args: Parameters<InventoryService['_createIngredient']>): ReturnType<InventoryService['_createIngredient']> {
    const result = await this._createIngredient(...args);
    await this.syncDishAvailability(args[0] as string);
    return result;
  }

  async updateIngredient(...args: Parameters<InventoryService['_updateIngredient']>): ReturnType<InventoryService['_updateIngredient']> {
    const result = await this._updateIngredient(...args);
    await this.syncDishAvailability(args[1] as string);
    return result;
  }

  async adjustStock(...args: Parameters<InventoryService['_adjustStock']>): ReturnType<InventoryService['_adjustStock']> {
    const result = await this._adjustStock(...args);
    await this.syncDishAvailability(args[1] as string);
    return result;
  }

  async receiveStock(...args: Parameters<InventoryService['_receiveStock']>): ReturnType<InventoryService['_receiveStock']> {
    const result = await this._receiveStock(...args);
    await this.syncDishAvailability(args[0] as string);
    return result;
  }

  /**
   * Is Inventory currently usable by the organisation that owns this outlet?
   * Plan + platform kill switch + per-restaurant override are decided by the shared resolver (`decideFeature`), and a lapsed
   * subscription counts as "not entitled". An outlet with no organisation (legacy rows) has no plan, so nothing changes for it.
   * Stock is only ever moved automatically while this is true: an organisation that lost Inventory (downgrade, expiry, a
   * switched-off feature) must not keep having stock deducted, dishes auto-hidden, or movements written behind a locked screen.
   */
  async isInventoryEntitled(restaurantId: string): Promise<boolean> {
    if (!restaurantId) return true;
    const outlet = await this.restaurantRepo.findOne({ where: { id: restaurantId } });
    const orgId = outlet?.organizationId;
    if (!orgId) return true;
    if ((await getOrgAccess(this.dataSource, orgId)).blocked) return false;
    return (await decideFeature(this.dataSource, orgId, 'INVENTORY')).allowed;
  }

  /**
   * With an EntityManager (the order's own transaction) as the last argument, the caller has ALREADY checked
   * isInventoryEntitled() before opening its transaction, and every query here runs on that one connection. Taking a second
   * pool connection while the order transaction holds the first deadlocks the pool under load (T-074).
   */
  async deductInventoryForOrder(...args: Parameters<InventoryService['_deductInventoryForOrder']>): ReturnType<InventoryService['_deductInventoryForOrder']> {
    if (!isEntityManager(args[args.length - 1]) && !(await this.isInventoryEntitled(args[0] as string))) {
      this.logger.debug(`Inventory deduction skipped for restaurant ${String(args[0])}: Inventory is not available to this organisation`);
      return;
    }
    const result = await this._deductInventoryForOrder(...args);
    // Inside the caller's transaction the stock is not committed yet: the caller runs syncDishAvailability after commit
    if (!isEntityManager(args[args.length - 1])) await this.syncDishAvailability(args[0] as string);
    return result;
  }

  async reverseInventoryForCancelledOrder(...args: Parameters<InventoryService['_reverseInventoryForCancelledOrder']>): ReturnType<InventoryService['_reverseInventoryForCancelledOrder']> {
    const result = await this._reverseInventoryForCancelledOrder(...args);
    // Inside the caller's transaction the stock is not committed yet: the caller runs syncDishAvailability after commit
    if (!isEntityManager(args[args.length - 1])) await this.syncDishAvailability(args[0] as string);
    return result;
  }

  /** Same contract as deductInventoryForOrder: with an EntityManager the caller checked entitlement before its transaction (T-074). */
  async adjustInventoryForOrderEdit(...args: Parameters<InventoryService['_adjustInventoryForOrderEdit']>): ReturnType<InventoryService['_adjustInventoryForOrderEdit']> {
    if (!isEntityManager(args[args.length - 1]) && !(await this.isInventoryEntitled(args[0] as string))) {
      this.logger.debug(`Inventory adjustment for an order edit skipped for restaurant ${String(args[0])}: Inventory is not available`);
      return;
    }
    const result = await this._adjustInventoryForOrderEdit(...args);
    // Inside the caller's transaction the stock is not committed yet: the caller runs syncDishAvailability after commit
    if (!isEntityManager(args[args.length - 1])) await this.syncDishAvailability(args[0] as string);
    return result;
  }

  /**
   * ERP link between stock and the menu: a dish whose recipe can no longer be made from the stock on hand is
   * marked sold out automatically (and flagged `autoDisabled`); when stock returns it is switched back on.
   * Dishes a manager hid by hand are never touched.
   */
  async syncDishAvailability(restaurantId: string): Promise<void> {
    if (!restaurantId) return;
    try {
      // Without Inventory the automatic hiding/showing of dishes must not run (the manager can still switch dishes by hand)
      if (!(await this.isInventoryEntitled(restaurantId))) return;
      const slug = (await this.restaurantRepo.findOne({ where: { id: restaurantId } }))?.slug || '';
      const recipes = await this.recipeRepo.find({
        where: { restaurantId, isActive: true },
        relations: { ingredients: { ingredient: true }, menuItem: true },
      });
      for (const r of recipes) {
        const item = r.menuItem;
        if (!item || item.deletedAt) continue;
        const canMake = (r.ingredients || []).every((ri) => {
          const ing = ri.ingredient;
          if (!ing) return true;
          const need = Number(ri.quantity) * this.getUnitConversionFactor(ri.unit, ing.unit);
          return Number(ing.currentStock) + 1e-9 >= need;
        });
        if (!canMake && item.isAvailable) {
          // Only these two columns, and only if nobody changed the dish meanwhile: saving the whole row would undo a manager's edit
          const hidden = await this.menuItemRepo.update({ id: item.id, isAvailable: true }, { isAvailable: false, autoDisabled: true });
          if (!hidden.affected) continue;
          this.eventsGateway?.emitMenuAvailability(slug, { id: item.id, name: item.name, isAvailable: false, auto: true });
          await this.auditService.record({
            restaurantId, entityType: 'MENU_ITEM', entityId: item.id, action: 'AUTO_SOLD_OUT',
            reason: 'An ingredient ran below the recipe quantity', metadata: { name: item.name },
          }).catch(() => undefined);
        } else if (canMake && !item.isAvailable && item.autoDisabled) {
          const shown = await this.menuItemRepo.update({ id: item.id, isAvailable: false, autoDisabled: true }, { isAvailable: true, autoDisabled: false });
          if (!shown.affected) continue;
          this.eventsGateway?.emitMenuAvailability(slug, { id: item.id, name: item.name, isAvailable: true, auto: true });
          await this.auditService.record({
            restaurantId, entityType: 'MENU_ITEM', entityId: item.id, action: 'AUTO_RESTOCKED',
            reason: 'Stock is back above the recipe quantity', metadata: { name: item.name },
          }).catch(() => undefined);
        }
      }
    } catch (err) {
      this.logger.warn(`Dish availability sync failed: ${(err as Error).message}`);
    }
  }

  private async _createIngredient(
    restaurantId: string,
    dto: CreateIngredientDto,
    actor?: any,
    idempotencyKey?: string,
  ): Promise<Ingredient> {
    const restaurant = await this.restaurantRepo.findOne({ where: { id: restaurantId } });
    if (!restaurant) {
      throw new NotFoundException(`Restaurant '${restaurantId}' not found`);
    }

    const cleanName = dto.name.trim();
    const openingKey = idempotencyKey?.trim() ? scopedKey('open', idempotencyKey, restaurantId) : null;

    const openingStock = Number(dto.openingStock ?? 0);
    const minStock = Number(dto.minimumStock ?? 0);
    const cost = Number(dto.costPerUnit ?? 0);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // One new ingredient at a time per outlet, so a double tap cannot create the same one twice
      await queryRunner.manager.createQueryBuilder(Restaurant, 'r').setLock('pessimistic_write').where('r.id = :id', { id: restaurantId }).getOne();
      if (openingKey) {
        const done = await queryRunner.manager.findOne(StockMovement, { where: { idempotencyKey: openingKey }, relations: { ingredient: true } });
        if (done) {
          await queryRunner.commitTransaction();
          return done.ingredient;
        }
      }
      const existing = await queryRunner.manager.findOne(Ingredient, { where: { restaurantId, name: cleanName, isActive: true } });
      if (existing) {
        throw new ConflictException(`Ingredient '${cleanName}' already exists in this outlet`);
      }

      const ingredient = queryRunner.manager.create(Ingredient, {
        restaurantId,
        name: cleanName,
        sku: dto.sku?.trim() || null,
        unit: dto.unit,
        currentStock: openingStock,
        minimumStock: minStock,
        costPerUnit: cost,
        isActive: true,
      });

      const savedIngredient = await queryRunner.manager.save(Ingredient, ingredient);

      if (openingStock > 0) {
        const movementKey = openingKey || `open-${savedIngredient.id}-${Date.now()}`;
        const movement = queryRunner.manager.create(StockMovement, {
          restaurantId,
          ingredientId: savedIngredient.id,
          type: StockMovementType.OPENING_STOCK,
          quantity: openingStock,
          balanceAfter: openingStock,
          reason: 'Initial opening stock setup',
          actorStaffId: actor?.id || null,
          idempotencyKey: movementKey,
        });
        await queryRunner.manager.save(StockMovement, movement);
      }

      await queryRunner.commitTransaction();

      await this.auditService.record({
        restaurantId,
        entityType: 'Ingredient',
        entityId: savedIngredient.id,
        action: AuditAction.INGREDIENT_CREATED,
        staffId: actor?.id,
        staffName: actor?.name,
        staffRole: actor?.role,
        reason: `Ingredient '${savedIngredient.name}' created with opening stock ${openingStock} ${savedIngredient.unit}`,
        metadata: { openingStock, unit: savedIngredient.unit },
      });

      return savedIngredient;
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * List ingredients for an outlet with optional active filter.
   */
  async findAllIngredients(restaurantId: string, activeOnly = false): Promise<Ingredient[]> {
    const query = this.ingredientRepo
      .createQueryBuilder('i')
      .where('i.restaurant_id = :restaurantId', { restaurantId })
      .orderBy('i.name', 'ASC');

    if (activeOnly) {
      query.andWhere('i.is_active = true');
    }

    return query.getMany();
  }

  /**
   * Retrieve single ingredient by ID with tenant check.
   */
  async findIngredientById(id: string, restaurantId?: string): Promise<Ingredient> {
    const ingredient = await this.ingredientRepo.findOne({
      where: { id },
      relations: { restaurant: true },
    });

    if (!ingredient) {
      throw new NotFoundException(`Ingredient with ID '${id}' not found`);
    }

    if (restaurantId && ingredient.restaurantId !== restaurantId) {
      throw new ForbiddenException('Access denied: Ingredient belongs to another outlet');
    }

    return ingredient;
  }

  /**
   * Update ingredient metadata (minimum stock, cost, unit, name).
   */
  private async _updateIngredient(
    id: string,
    restaurantId: string,
    dto: UpdateIngredientDto,
    actor?: any,
  ): Promise<Ingredient> {
    await this.findIngredientById(id, restaurantId);

    // On the locked row: an order or a delivery moving this ingredient's stock at the same moment must not be overwritten
    const saved = await this.dataSource.transaction(async (em) => {
      const ingredient = await em
        .createQueryBuilder(Ingredient, 'i')
        .setLock('pessimistic_write')
        .where('i.id = :id AND i.restaurant_id = :restaurantId', { id, restaurantId })
        .getOne();
      if (!ingredient) throw new NotFoundException(`Ingredient with ID '${id}' not found`);

      const cleanName = dto.name?.trim() || ingredient.name;
      const restoring = dto.isActive === true && !ingredient.isActive;
      if (cleanName !== ingredient.name || restoring) {
        const duplicate = await em.findOne(Ingredient, { where: { restaurantId, name: cleanName, isActive: true, id: Not(id) } });
        if (duplicate) throw new ConflictException(`Another ingredient named '${cleanName}' already exists`);
        ingredient.name = cleanName;
      }

      const unitChanges = dto.unit !== undefined && dto.unit !== ingredient.unit;
      const archiving = dto.isActive === false && ingredient.isActive;
      if (unitChanges || archiving) {
        const lines = await em.find(RecipeIngredient, {
          where: { ingredientId: id, recipe: { isActive: true, menuItem: { deletedAt: IsNull() } } },
          relations: { recipe: { menuItem: true } },
        });
        const dishes = [...new Set(lines.map((l) => l.recipe.menuItem.name))];
        const dishList = `${dishes.slice(0, 3).join(', ')}${dishes.length > 3 ? ` and ${dishes.length - 3} more` : ''}`;
        // Orders for those dishes would go on needing (and running out of) an ingredient nobody can see any more
        if (archiving && dishes.length > 0) {
          throw new ConflictException(`'${ingredient.name}' is still used in the recipe of ${dishList}. Change or remove the recipe first, then archive it.`);
        }
        if (unitChanges && (Number(ingredient.currentStock) !== 0 || dishes.length > 0)) {
          throw new BadRequestException(
            dishes.length > 0
              ? `The unit of '${ingredient.name}' cannot change while the recipe of ${dishList} uses it.`
              : `The unit of '${ingredient.name}' cannot change while it has stock, because ${ingredient.currentStock} ${ingredient.unit} would become ${ingredient.currentStock} ${dto.unit}. Adjust the stock to zero first, or add a new ingredient.`,
          );
        }
        if (unitChanges) ingredient.unit = dto.unit!;
      }

      if (dto.sku !== undefined) ingredient.sku = dto.sku ? dto.sku.trim() : null;
      if (dto.minimumStock !== undefined) ingredient.minimumStock = Number(dto.minimumStock);
      if (dto.costPerUnit !== undefined) ingredient.costPerUnit = Number(dto.costPerUnit);
      if (dto.isActive !== undefined) ingredient.isActive = dto.isActive;

      return em.save(Ingredient, ingredient);
    });

    await this.auditService.record({
      restaurantId,
      entityType: 'Ingredient',
      entityId: saved.id,
      action: AuditAction.INGREDIENT_UPDATED,
      staffId: actor?.id,
      staffName: actor?.name,
      staffRole: actor?.role,
      reason: `Ingredient '${saved.name}' metadata updated`,
      metadata: { minimumStock: saved.minimumStock, costPerUnit: saved.costPerUnit },
    });

    return saved;
  }

  /**
   * Manual Stock Adjustment with atomic row-level lock and idempotency.
   */
  private async _adjustStock(
    id: string,
    restaurantId: string,
    dto: AdjustStockDto,
    actor?: any,
    idempotencyKey?: string,
  ): Promise<{ ingredient: Ingredient; movement: StockMovement }> {
    // Only manual kinds may be written from here (T-062): order, delivery and opening movements are the system's
    const type = dto.type ?? (Number(dto.quantityDelta) < 0 ? StockMovementType.WASTAGE : StockMovementType.MANUAL_ADJUSTMENT);
    if (type !== StockMovementType.MANUAL_ADJUSTMENT && type !== StockMovementType.WASTAGE) {
      throw new BadRequestException('A manual change is either a manual adjustment or wastage.');
    }
    if (type === StockMovementType.WASTAGE && Number(dto.quantityDelta) > 0) {
      throw new BadRequestException('Wastage reduces stock: enter it as a negative amount.');
    }

    // The client's key is scoped to this outlet and ingredient, so the same key used elsewhere is never "replayed" here (T-062)
    const cleanKey = idempotencyKey && idempotencyKey.trim()
      ? scopedKey('adj', idempotencyKey, restaurantId, id)
      : `adj-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    // Check idempotency first
    const existingMovement = await this.stockMovementRepo.findOne({
      where: { idempotencyKey: cleanKey, restaurantId, ingredientId: id },
      relations: { ingredient: true },
    });
    if (existingMovement) {
      return {
        ingredient: existingMovement.ingredient,
        movement: existingMovement,
      };
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Row-level lock to prevent concurrent race conditions
      const ingredient = await queryRunner.manager
        .createQueryBuilder(Ingredient, 'i')
        .setLock('pessimistic_write')
        .where('i.id = :id AND i.restaurant_id = :restaurantId', { id, restaurantId })
        .getOne();

      if (!ingredient) {
        throw new NotFoundException(`Ingredient '${id}' not found in outlet '${restaurantId}'`);
      }

      // Looked up again under the lock: the same request sent twice at once waits here and then finds the first one's movement
      const raced = await queryRunner.manager.findOne(StockMovement, { where: { idempotencyKey: cleanKey } });
      if (raced) {
        await queryRunner.commitTransaction();
        return { ingredient, movement: raced };
      }

      const delta = Number(dto.quantityDelta);
      const current = Number(ingredient.currentStock);
      const balanceAfter = Math.round((current + delta) * 1000) / 1000;

      if (balanceAfter < 0) {
        throw new BadRequestException(
          `Cannot reduce stock by ${Math.abs(delta)} ${ingredient.unit}. Current balance is ${current} ${ingredient.unit}.`,
        );
      }

      ingredient.currentStock = balanceAfter;
      const updatedIngredient = await queryRunner.manager.save(Ingredient, ingredient);

      const movement = queryRunner.manager.create(StockMovement, {
        restaurantId,
        ingredientId: id,
        type,
        quantity: delta,
        balanceAfter,
        reason: ledgerText(dto.reason.trim()),
        actorStaffId: actor?.id || null,
        idempotencyKey: cleanKey,
      });

      const savedMovement = await queryRunner.manager.save(StockMovement, movement);
      await queryRunner.commitTransaction();

      await this.auditService.record({
        restaurantId,
        entityType: 'Ingredient',
        entityId: id,
        action: AuditAction.STOCK_ADJUSTED,
        staffId: actor?.id,
        staffName: actor?.name,
        staffRole: actor?.role,
        reason: `Stock adjusted by ${delta > 0 ? '+' : ''}${delta} ${ingredient.unit} (Reason: ${dto.reason})`,
        metadata: { delta, balanceAfter, movementId: savedMovement.id },
      });

      return { ingredient: updatedIngredient, movement: savedMovement };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Batch receive stock from supplier delivery.
   */
  private async _receiveStock(
    restaurantId: string,
    dto: ReceiveStockDto,
    actor?: any,
    idempotencyKey?: string,
  ): Promise<{ receivedMovements: StockMovement[]; updatedIngredients: Ingredient[] }> {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('At least one item must be included in stock receipt');
    }

    const batchKey = idempotencyKey?.trim() || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    // Verify outlet exists
    const restaurant = await this.restaurantRepo.findOne({ where: { id: restaurantId } });
    if (!restaurant) {
      throw new NotFoundException(`Restaurant '${restaurantId}' not found`);
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Sort ingredient IDs to avoid database deadlocks during multi-row lock
      const sortedItemDtos = [...dto.items].sort((a, b) => a.ingredientId.localeCompare(b.ingredientId));
      const receivedMovements: StockMovement[] = [];
      const updatedIngredients: Ingredient[] = [];

      let itemIndex = 0;
      for (const item of sortedItemDtos) {
        const itemKey = scopedKey('rec', batchKey, restaurantId, item.ingredientId, String(itemIndex++));

        const ingredient = await queryRunner.manager
          .createQueryBuilder(Ingredient, 'i')
          .setLock('pessimistic_write')
          .where('i.id = :id AND i.restaurant_id = :restaurantId', {
            id: item.ingredientId,
            restaurantId,
          })
          .getOne();

        if (!ingredient) {
          throw new BadRequestException(
            `Ingredient '${item.ingredientId}' not found in outlet '${restaurantId}'`,
          );
        }

        // Idempotency per line, checked under the lock so the same delivery sent twice at once is still counted once
        const existing = await queryRunner.manager.findOne(StockMovement, {
          where: { idempotencyKey: itemKey },
        });
        if (existing) {
          receivedMovements.push(existing);
          continue;
        }

        const qty = Number(item.quantity);
        const onHand = Math.max(0, Number(ingredient.currentStock) || 0);
        const newBalance = Math.round((Number(ingredient.currentStock) + qty) * 1000) / 1000;
        ingredient.currentStock = newBalance;

        // Weighted average cost (T-045): stock on hand keeps its old cost, the delivery brings its own, so food cost no longer
        // jumps to the latest invoice price with every delivery.
        if (item.costPerUnit !== undefined && Number(item.costPerUnit) > 0) {
          ingredient.costPerUnit = weightedAverageCost(onHand, Number(ingredient.costPerUnit) || 0, qty, Number(item.costPerUnit));
        }

        const savedIng = await queryRunner.manager.save(Ingredient, ingredient);
        updatedIngredients.push(savedIng);

        const reason = [
          dto.supplierName ? `Supplier: ${dto.supplierName}` : null,
          dto.invoiceNumber ? `Invoice: ${dto.invoiceNumber}` : null,
          item.notes ? item.notes : null,
        ]
          .filter(Boolean)
          .join(' | ') || 'Stock received from supplier';

        const movement = queryRunner.manager.create(StockMovement, {
          restaurantId,
          ingredientId: item.ingredientId,
          type: StockMovementType.RECEIVED,
          quantity: qty,
          balanceAfter: newBalance,
          reason: ledgerText(reason),
          actorStaffId: actor?.id || null,
          idempotencyKey: itemKey,
        });

        const savedMovement = await queryRunner.manager.save(StockMovement, movement);
        receivedMovements.push(savedMovement);
      }

      await queryRunner.commitTransaction();

      await this.auditService.record({
        restaurantId,
        entityType: 'Inventory',
        entityId: restaurantId,
        action: AuditAction.STOCK_RECEIVED,
        staffId: actor?.id,
        staffName: actor?.name,
        staffRole: actor?.role,
        reason: `Received ${receivedMovements.length} stock line items. Ref: ${dto.invoiceNumber || 'N/A'}`,
        metadata: {
          invoiceNumber: dto.invoiceNumber,
          supplierName: dto.supplierName,
          itemCount: receivedMovements.length,
        },
      });

      return { receivedMovements, updatedIngredients };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Query audited stock movements ledger.
   */
  async findStockMovements(restaurantId: string, query: StockMovementQueryDto) {
    const qb = this.stockMovementRepo
      .createQueryBuilder('m')
      .leftJoinAndSelect('m.ingredient', 'ingredient')
      // Never the whole staff row: it carries the password, PIN and two-step sign-in secrets
      .leftJoin('m.actor', 'actor')
      .addSelect(['actor.id', 'actor.name', 'actor.role'])
      .where('m.restaurant_id = :restaurantId', { restaurantId });

    if (query.ingredientId) {
      qb.andWhere('m.ingredient_id = :ingredientId', { ingredientId: query.ingredientId });
    }

    if (query.type) {
      qb.andWhere('m.type = :type', { type: query.type });
    }

    if (query.startDate) {
      const start = new Date(query.startDate);
      if (!isNaN(start.getTime())) {
        qb.andWhere('m.created_at >= :start', { start: start.toISOString() });
      }
    }

    if (query.endDate) {
      const end = new Date(query.endDate);
      if (!isNaN(end.getTime())) {
        qb.andWhere('m.created_at <= :end', { end: end.toISOString() });
      }
    }

    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 50));
    const skip = (page - 1) * limit;

    qb.orderBy('m.created_at', 'DESC').skip(skip).take(limit);

    const [items, total] = await qb.getManyAndCount();
    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Returns active low-stock (< min) and out-of-stock (<= 0) alerts.
   */
  async getLowStockAlerts(restaurantId: string): Promise<{
    outOfStock: Ingredient[];
    lowStock: Ingredient[];
    healthyCount: number;
  }> {
    const ingredients = await this.findAllIngredients(restaurantId, true);

    const outOfStock: Ingredient[] = [];
    const lowStock: Ingredient[] = [];
    let healthyCount = 0;

    for (const ing of ingredients) {
      const stock = Number(ing.currentStock);
      const min = Number(ing.minimumStock);

      if (stock <= 0) {
        outOfStock.push(ing);
      } else if (stock <= min && min > 0) {
        lowStock.push(ing);
      } else {
        healthyCount++;
      }
    }

    return {
      outOfStock,
      lowStock,
      healthyCount,
    };
  }

  /**
   * Safe unit conversion factor between recipe ingredient and inventory stock.
   * Converts recipe unit to ingredient stock unit:
   * e.g. recipe in GRAM, ingredient in KG -> factor is 0.001
   * e.g. recipe in ML, ingredient in LITRE -> factor is 0.001
   */
  getUnitConversionFactor(fromUnit: string, toUnit: string): number {
    if (fromUnit === toUnit) return 1;
    // Mass conversions
    if (fromUnit === UnitOfMeasure.GRAM && toUnit === UnitOfMeasure.KG) return 0.001;
    if (fromUnit === UnitOfMeasure.KG && toUnit === UnitOfMeasure.GRAM) return 1000;
    // Volume conversions
    if (fromUnit === UnitOfMeasure.ML && toUnit === UnitOfMeasure.LITRE) return 0.001;
    if (fromUnit === UnitOfMeasure.LITRE && toUnit === UnitOfMeasure.ML) return 1000;
    // Incompatible units
    throw new BadRequestException(
      `Incompatible unit conversion from ${fromUnit} to ${toUnit}. Only compatible mass (KG/GRAM) or volume (LITRE/ML) units can be converted.`,
    );
  }

  /**
   * Create or update recipe for a menu item.
   * Increments version on update and marks previous versions inactive.
   */
  async upsertRecipe(
    restaurantId: string,
    dto: CreateRecipeDto,
    actor?: any,
  ): Promise<Recipe> {
    const restaurant = await this.restaurantRepo.findOne({ where: { id: restaurantId } });
    if (!restaurant) {
      throw new NotFoundException(`Restaurant '${restaurantId}' not found`);
    }

    const menuItem = await this.menuItemRepo.findOne({
      where: { id: dto.menuItemId, restaurantId },
    });
    if (!menuItem) {
      throw new NotFoundException(`Menu item '${dto.menuItemId}' not found in outlet '${restaurantId}'`);
    }

    if (!dto.ingredients || dto.ingredients.length === 0) {
      throw new BadRequestException('Recipe must include at least one ingredient');
    }

    // Verify all ingredients exist in this restaurant, reject duplicates, and validate unit compatibility
    const foundIngredients = await this.ingredientRepo.find({
      where: { restaurantId },
    });
    const foundMap = new Map(foundIngredients.map((ing) => [ing.id, ing]));

    const seenIngredientIds = new Set<string>();
    for (const item of dto.ingredients) {
      if (seenIngredientIds.has(item.ingredientId)) {
        throw new BadRequestException(`Duplicate ingredient entry in recipe: '${item.ingredientId}'`);
      }
      seenIngredientIds.add(item.ingredientId);

      const ing = foundMap.get(item.ingredientId);
      if (!ing || !ing.isActive) {
        throw new BadRequestException(`Ingredient '${item.ingredientId}' not found or inactive in this outlet`);
      }

      // Validates compatible unit pairing (e.g. GRAM <-> KG, ML <-> LITRE) or throws BadRequestException
      const factor = this.getUnitConversionFactor(item.unit, ing.unit);
      // Stock is kept to a thousandth of its unit: a smaller portion would round to nothing and never be deducted
      if (Math.round(Number(item.quantity) * factor * 1000) === 0) {
        throw new BadRequestException(
          `${item.quantity} ${item.unit} of '${ing.name}' is too small to deduct, because its stock is counted in ${ing.unit}. Add the ingredient in ${item.unit} instead.`,
        );
      }
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Find existing active recipe for this menu item
      const existing = await queryRunner.manager.findOne(Recipe, {
        where: { restaurantId, menuItemId: dto.menuItemId, isActive: true },
      });

      let version = 1;
      if (existing) {
        version = existing.version + 1;
        existing.isActive = false;
        await queryRunner.manager.save(Recipe, existing);
      }

      const recipe = queryRunner.manager.create(Recipe, {
        restaurantId,
        menuItemId: dto.menuItemId,
        version,
        isActive: true,
        notes: dto.notes ? dto.notes.trim() : null,
      });

      const savedRecipe = await queryRunner.manager.save(Recipe, recipe);

      const recipeIngredients = dto.ingredients.map((ing) =>
        queryRunner.manager.create(RecipeIngredient, {
          recipeId: savedRecipe.id,
          ingredientId: ing.ingredientId,
          quantity: ing.quantity,
          unit: ing.unit,
        }),
      );

      await queryRunner.manager.save(RecipeIngredient, recipeIngredients);
      await queryRunner.commitTransaction();

      await this.auditService.record({
        restaurantId,
        entityType: 'Recipe',
        entityId: savedRecipe.id,
        action: existing ? AuditAction.RECIPE_UPDATED : AuditAction.RECIPE_CREATED,
        staffId: actor?.id,
        staffName: actor?.name,
        staffRole: actor?.role,
        reason: `Recipe for '${menuItem.name}' (v${version}) saved with ${recipeIngredients.length} ingredients`,
        metadata: { menuItemId: dto.menuItemId, version, ingredientCount: recipeIngredients.length },
      });

      // A new or changed recipe can make the dish impossible, or possible again, with the stock on hand
      await this.syncDishAvailability(restaurantId);
      return this.findRecipeByMenuItem(restaurantId, dto.menuItemId);
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Detach the recipe from a dish (T-064): the dish stops deducting stock. The recipe is kept (inactive) so past stock movements
   * still point at the version they used; attaching a recipe again starts the next version.
   */
  async removeRecipe(restaurantId: string, menuItemId: string, actor?: any): Promise<{ removed: true; menuItemId: string }> {
    const recipe = await this.recipeRepo.findOne({ where: { restaurantId, menuItemId, isActive: true }, relations: { menuItem: true } });
    if (!recipe) throw new NotFoundException('This dish has no recipe to remove.');
    recipe.isActive = false;
    await this.recipeRepo.save(recipe);
    await this.auditService.record({
      restaurantId,
      entityType: 'Recipe',
      entityId: recipe.id,
      action: AuditAction.RECIPE_REMOVED,
      staffId: actor?.id,
      staffName: actor?.name,
      staffRole: actor?.role,
      reason: `Recipe for '${recipe.menuItem?.name ?? menuItemId}' (v${recipe.version}) removed`,
      metadata: { menuItemId, version: recipe.version },
    });
    // Without a recipe nothing would ever switch an automatically sold-out dish back on. One hidden by hand stays hidden.
    const shown = await this.menuItemRepo.update({ id: menuItemId, restaurantId, isAvailable: false, autoDisabled: true }, { isAvailable: true, autoDisabled: false });
    if (shown.affected) {
      const slug = (await this.restaurantRepo.findOne({ where: { id: restaurantId } }))?.slug || '';
      this.eventsGateway?.emitMenuAvailability(slug, { id: menuItemId, name: recipe.menuItem?.name ?? '', isAvailable: true, auto: true });
    }
    return { removed: true, menuItemId };
  }

  /**
   * Find active recipe for a menu item with ingredient details.
   */
  async findRecipeByMenuItem(restaurantId: string, menuItemId: string): Promise<Recipe> {
    const recipe = await this.recipeRepo.findOne({
      where: { restaurantId, menuItemId, isActive: true },
      relations: {
        ingredients: { ingredient: true },
        menuItem: true,
      },
    });

    if (!recipe) {
      throw new NotFoundException(`No active recipe found for menu item '${menuItemId}'`);
    }

    return recipe;
  }

  /**
   * List all active recipes in an outlet.
   */
  async findAllRecipes(restaurantId: string): Promise<Recipe[]> {
    return this.recipeRepo.find({
      where: { restaurantId, isActive: true },
      relations: {
        ingredients: { ingredient: true },
        menuItem: true,
      },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Atomic inventory deduction for confirmed order.
   * Deducts ingredients when order enters RECEIVED.
   * Row-level write locks prevent overselling across concurrent orders.
   */
  private async _deductInventoryForOrder(
    restaurantId: string,
    orderId: string,
    orderItems: Array<{ menuItemId: string; quantity: number; name?: string }>,
    outerManager?: EntityManager,
  ): Promise<void> {
    // On the caller's connection when inside its transaction (T-074)
    const restaurant = outerManager
      ? await outerManager.getRepository(Restaurant).findOne({ where: { id: restaurantId } })
      : await this.restaurantRepo.findOne({ where: { id: restaurantId } });
    if (!restaurant || !restaurant.autoDeductInventory) {
      this.logger.debug(`Auto inventory deduction skipped for restaurant ${restaurantId}`);
      return;
    }

    // 1. Collect all menu item IDs and load active recipes
    const menuItemIds = [...new Set(orderItems.map((i) => i.menuItemId))];
    const recipes = await (outerManager ? outerManager.getRepository(Recipe) : this.recipeRepo).find({
      where: {
        restaurantId,
        isActive: true,
      },
      relations: {
        ingredients: { ingredient: true },
        menuItem: true,
      },
    });

    const recipeMap = new Map<string, Recipe>();
    for (const r of recipes) {
      if (menuItemIds.includes(r.menuItemId)) {
        recipeMap.set(r.menuItemId, r);
      }
    }

    // If no active recipes exist for ordered items, nothing to deduct
    if (recipeMap.size === 0) {
      return;
    }

    // 2. Consolidate required ingredient amounts across all ordered items
    const requiredAmounts = new Map<string, {
      ingredient: Ingredient;
      requiredQty: number;
      recipeVersions: Set<number>;
      itemNames: Set<string>;
    }>();

    for (const item of orderItems) {
      const recipe = recipeMap.get(item.menuItemId);
      if (!recipe || !recipe.ingredients) continue;

      for (const ri of recipe.ingredients) {
        const ing = ri.ingredient;
        if (!ing) continue;

        const factor = this.getUnitConversionFactor(ri.unit, ing.unit);
        const needed = Math.round(Number(ri.quantity) * factor * Number(item.quantity) * 1000) / 1000;
        const existing = requiredAmounts.get(ing.id);

        if (existing) {
          existing.requiredQty = Math.round((existing.requiredQty + needed) * 1000) / 1000;
          existing.recipeVersions.add(recipe.version);
          existing.itemNames.add(recipe.menuItem?.name || item.name || 'Dish');
        } else {
          requiredAmounts.set(ing.id, {
            ingredient: ing,
            requiredQty: Math.round(needed * 1000) / 1000,
            recipeVersions: new Set([recipe.version]),
            itemNames: new Set([recipe.menuItem?.name || item.name || 'Dish']),
          });
        }
      }
    }

    if (requiredAmounts.size === 0) {
      return;
    }

    // 3. Acquire row-level locks and deduct stock inside a concurrency-safe transaction
    // Sort ingredient IDs alphabetically to prevent deadlocks
    const sortedIngredientIds = Array.from(requiredAmounts.keys()).sort();

    // With an outer transaction (the order's own) the stock change commits or rolls back WITH the order (T-043).
    const queryRunner = outerManager ? null : this.dataSource.createQueryRunner();
    if (queryRunner) {
      await queryRunner.connect();
      await queryRunner.startTransaction();
    }
    const txManager: EntityManager = outerManager ?? queryRunner!.manager;

    try {
      const recordedMovements: StockMovement[] = [];

      for (const ingredientId of sortedIngredientIds) {
        const req = requiredAmounts.get(ingredientId)!;
        const movementKey = `ord-deduct-${orderId}-${ingredientId}`;

        // Check idempotency first
        const existingMovement = await txManager.findOne(StockMovement, {
          where: { idempotencyKey: movementKey },
        });
        if (existingMovement) {
          continue;
        }

        // Lock ingredient row
        const lockedIng = await txManager
          .createQueryBuilder(Ingredient, 'i')
          .setLock('pessimistic_write')
          .where('i.id = :id AND i.restaurant_id = :restaurantId', {
            id: ingredientId,
            restaurantId,
          })
          .getOne();

        if (!lockedIng) {
          throw new BadRequestException(`Ingredient '${ingredientId}' not found for deduction`);
        }

        const currentStock = Number(lockedIng.currentStock);
        if (currentStock < req.requiredQty) {
          const dishList = Array.from(req.itemNames).join(', ');
          throw new InsufficientStockException(
            `Insufficient stock for '${lockedIng.name}' to fulfill ${dishList}. Available: ${currentStock} ${lockedIng.unit}, Required: ${req.requiredQty} ${lockedIng.unit}.`,
            Array.from(req.itemNames),
          );
        }

        const balanceAfter = Math.round((currentStock - req.requiredQty) * 1000) / 1000;
        lockedIng.currentStock = balanceAfter;
        await txManager.save(Ingredient, lockedIng);

        const versionSummary = Array.from(req.recipeVersions).join(',');
        const itemSummary = Array.from(req.itemNames).join(', ');
        const movement = txManager.create(StockMovement, {
          restaurantId,
          ingredientId,
          type: StockMovementType.ORDER_CONSUMPTION,
          quantity: -req.requiredQty,
          balanceAfter,
          reason: ledgerText(`Order ${orderId} preparation: ${itemSummary} (Recipe v${versionSummary})`),
          referenceOrderId: orderId,
          idempotencyKey: movementKey,
        });

        const savedMov = await txManager.save(StockMovement, movement);
        recordedMovements.push(savedMov);
      }

      if (queryRunner) await queryRunner.commitTransaction();

      // Automatic deductions are recorded line by line in stock_movements (with the order id): a second summary row in the
      // audit log only repeated a count and buried the manual changes people actually need to review.
    } catch (err) {
      if (queryRunner) await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      if (queryRunner) await queryRunner.release();
    }
  }

  /** Per ingredient, what an order has taken from stock and not given back yet. */
  private async stockHeldByOrder(txManager: EntityManager, restaurantId: string, orderId: string): Promise<Map<string, number>> {
    const held = new Map<string, number>();
    for (const type of [StockMovementType.ORDER_CONSUMPTION, StockMovementType.ORDER_CANCELLATION_REVERSAL]) {
      const movs = await txManager.find(StockMovement, { where: { restaurantId, referenceOrderId: orderId, type } });
      // consumption is stored negative
      for (const m of movs) held.set(m.ingredientId, Math.round(((held.get(m.ingredientId) || 0) - Number(m.quantity)) * 1000) / 1000);
    }
    return held;
  }

  /**
   * Reverse stock exactly once if an order is cancelled before PREPARING.
   * If cancelled after PREPARING starts, no automatic stock restoration is performed.
   */
  private async _reverseInventoryForCancelledOrder(
    restaurantId: string,
    orderId: string,
    actor?: any,
    reason?: string,
    outerManager?: EntityManager,
  ): Promise<void> {
    const queryRunner = outerManager ? null : this.dataSource.createQueryRunner();
    if (queryRunner) {
      await queryRunner.connect();
      await queryRunner.startTransaction();
    }
    const txManager: EntityManager = outerManager ?? queryRunner!.manager;

    try {
      // Restore what the order STILL holds, per ingredient: every consumption (creation and edits) minus everything already given
      // back (edit restores and earlier reversals). Restoring each consumption row on its own over-restored stock after an edit had
      // already returned part of it, and a net figure is idempotent by nature: once restored, the net is zero.
      const held = await this.stockHeldByOrder(txManager, restaurantId, orderId);
      const rows = [...held.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([ingredient_id, outstanding]) => ({ ingredient_id, outstanding }));

      for (const row of rows) {
        const { outstanding } = row;
        if (!(outstanding > 0)) continue;

        const lockedIng = await txManager
          .createQueryBuilder(Ingredient, 'i')
          .setLock('pessimistic_write')
          .where('i.id = :id AND i.restaurant_id = :restaurantId', { id: row.ingredient_id, restaurantId })
          .getOne();
        if (!lockedIng) continue;

        const newBalance = Math.round((Number(lockedIng.currentStock) + outstanding) * 1000) / 1000;
        lockedIng.currentStock = newBalance;
        await txManager.save(Ingredient, lockedIng);

        const reversal = txManager.create(StockMovement, {
          restaurantId,
          ingredientId: row.ingredient_id,
          type: StockMovementType.ORDER_CANCELLATION_REVERSAL,
          quantity: outstanding,
          balanceAfter: newBalance,
          reason: ledgerText(reason || `Stock restored from cancelled order ${orderId} (Prior to preparation)`),
          referenceOrderId: orderId,
          actorStaffId: actor?.id || null,
          idempotencyKey: `ord-rev-${orderId}-${row.ingredient_id}`,
        });
        await txManager.save(StockMovement, reversal);
      }

      if (queryRunner) await queryRunner.commitTransaction();
      // stock_movements holds the detail and the order's own cancellation audit explains why.
    } catch (err) {
      if (queryRunner) await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      if (queryRunner) await queryRunner.release();
    }
  }

  /**
   * Adjust inventory when an order's items/quantities are edited while in RECEIVED stage.
   * Calculates delta per dish recipe:
   * delta > 0 -> deducts additional required ingredients
   * delta < 0 -> restores unneeded ingredients
   */
  private async _adjustInventoryForOrderEdit(
    restaurantId: string,
    orderId: string,
    previousItems: Array<{ menuItemId: string; quantity: number; name?: string }>,
    newItems: Array<{ menuItemId: string; quantity: number; name?: string }>,
    actor?: any,
    outerManager?: EntityManager,
  ): Promise<void> {
    // On the caller's connection when inside its transaction (T-074)
    const restaurant = outerManager
      ? await outerManager.getRepository(Restaurant).findOne({ where: { id: restaurantId } })
      : await this.restaurantRepo.findOne({ where: { id: restaurantId } });
    if (!restaurant || !restaurant.autoDeductInventory) {
      return;
    }

    // Map item quantities: menuItemId -> delta quantity
    const itemDeltas = new Map<string, { deltaQty: number; name?: string }>();

    for (const prev of previousItems) {
      const cur = itemDeltas.get(prev.menuItemId) || { deltaQty: 0, name: prev.name };
      cur.deltaQty -= Number(prev.quantity);
      itemDeltas.set(prev.menuItemId, cur);
    }

    for (const next of newItems) {
      const cur = itemDeltas.get(next.menuItemId) || { deltaQty: 0, name: next.name };
      cur.deltaQty += Number(next.quantity);
      cur.name = next.name || cur.name;
      itemDeltas.set(next.menuItemId, cur);
    }

    // Filter to only items with non-zero delta
    const changedItemIds = Array.from(itemDeltas.entries())
      .filter(([_, d]) => d.deltaQty !== 0)
      .map(([id]) => id);

    if (changedItemIds.length === 0) {
      return; // No quantity change
    }

    // Load active recipes for changed items
    const recipes = await (outerManager ? outerManager.getRepository(Recipe) : this.recipeRepo).find({
      where: { restaurantId, isActive: true },
      relations: {
        ingredients: { ingredient: true },
        menuItem: true,
      },
    });

    const recipeMap = new Map<string, Recipe>();
    for (const r of recipes) {
      if (changedItemIds.includes(r.menuItemId)) {
        recipeMap.set(r.menuItemId, r);
      }
    }

    // Aggregate required delta per ingredient
    const ingredientDeltas = new Map<string, {
      ingredient: Ingredient;
      deltaQty: number; // positive = needs deduction, negative = needs restoration
      recipeVersions: Set<number>;
      itemNames: Set<string>;
    }>();

    for (const [menuItemId, itemDelta] of itemDeltas.entries()) {
      if (itemDelta.deltaQty === 0) continue;
      const recipe = recipeMap.get(menuItemId);
      if (!recipe || !recipe.ingredients) continue;

      for (const ri of recipe.ingredients) {
        const ing = ri.ingredient;
        if (!ing) continue;

        const factor = this.getUnitConversionFactor(ri.unit, ing.unit);
        const neededStockDelta = Number(ri.quantity) * factor * itemDelta.deltaQty;

        const existing = ingredientDeltas.get(ing.id);
        if (existing) {
          existing.deltaQty = Math.round((existing.deltaQty + neededStockDelta) * 1000) / 1000;
          existing.recipeVersions.add(recipe.version);
          existing.itemNames.add(recipe.menuItem?.name || itemDelta.name || 'Dish');
        } else {
          ingredientDeltas.set(ing.id, {
            ingredient: ing,
            deltaQty: Math.round(neededStockDelta * 1000) / 1000,
            recipeVersions: new Set([recipe.version]),
            itemNames: new Set([recipe.menuItem?.name || itemDelta.name || 'Dish']),
          });
        }
      }
    }

    if (ingredientDeltas.size === 0) {
      return;
    }

    const sortedIngredientIds = Array.from(ingredientDeltas.keys()).sort();
    // With an outer transaction (the order's own) the stock change commits or rolls back WITH the order (T-043).
    const queryRunner = outerManager ? null : this.dataSource.createQueryRunner();
    if (queryRunner) {
      await queryRunner.connect();
      await queryRunner.startTransaction();
    }
    const txManager: EntityManager = outerManager ?? queryRunner!.manager;

    try {
      const editTimestamp = Date.now();
      const held = await this.stockHeldByOrder(txManager, restaurantId, orderId);

      for (const ingredientId of sortedIngredientIds) {
        const deltaInfo = ingredientDeltas.get(ingredientId)!;
        if (deltaInfo.deltaQty === 0) continue;

        const lockedIng = await txManager
          .createQueryBuilder(Ingredient, 'i')
          .setLock('pessimistic_write')
          .where('i.id = :id AND i.restaurant_id = :restaurantId', {
            id: ingredientId,
            restaurantId,
          })
          .getOne();

        if (!lockedIng) {
          throw new BadRequestException(`Ingredient '${ingredientId}' not found for edit adjustment`);
        }

        const currentStock = Number(lockedIng.currentStock);

        if (deltaInfo.deltaQty > 0) {
          // Additional consumption
          if (currentStock < deltaInfo.deltaQty) {
            throw new InsufficientStockException(
              `Insufficient stock for '${lockedIng.name}' to fulfill edited order. Available: ${currentStock} ${lockedIng.unit}, Additional Required: ${deltaInfo.deltaQty} ${lockedIng.unit}.`,
              Array.from(deltaInfo.itemNames),
            );
          }

          const balanceAfter = Math.round((currentStock - deltaInfo.deltaQty) * 1000) / 1000;
          lockedIng.currentStock = balanceAfter;
          await txManager.save(Ingredient, lockedIng);

          const movement = txManager.create(StockMovement, {
            restaurantId,
            ingredientId,
            type: StockMovementType.ORDER_CONSUMPTION,
            quantity: -deltaInfo.deltaQty,
            balanceAfter,
            reason: ledgerText(`Order ${orderId} edited (+${deltaInfo.deltaQty} ${lockedIng.unit}): ${Array.from(deltaInfo.itemNames).join(', ')}`),
            referenceOrderId: orderId,
            actorStaffId: actor?.id || null,
            idempotencyKey: `ord-edit-deduct-${orderId}-${ingredientId}-${editTimestamp}`,
          });
          await txManager.save(StockMovement, movement);
        } else {
          // Return unneeded stock (deltaQty < 0)
          // Never more than the order took: the dish may have had no recipe, or a smaller one, when it was ordered
          const returnQty = Math.min(Math.abs(deltaInfo.deltaQty), held.get(ingredientId) ?? 0);
          if (!(returnQty > 0)) continue;
          const balanceAfter = Math.round((currentStock + returnQty) * 1000) / 1000;
          lockedIng.currentStock = balanceAfter;
          await txManager.save(Ingredient, lockedIng);

          const movement = txManager.create(StockMovement, {
            restaurantId,
            ingredientId,
            type: StockMovementType.ORDER_CANCELLATION_REVERSAL,
            quantity: returnQty,
            balanceAfter,
            reason: ledgerText(`Order ${orderId} edited (-${returnQty} ${lockedIng.unit} returned): ${Array.from(deltaInfo.itemNames).join(', ')}`),
            referenceOrderId: orderId,
            actorStaffId: actor?.id || null,
            idempotencyKey: `ord-edit-restore-${orderId}-${ingredientId}-${editTimestamp}`,
          });
          await txManager.save(StockMovement, movement);
        }
      }

      if (queryRunner) await queryRunner.commitTransaction();
    } catch (err) {
      if (queryRunner) await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      if (queryRunner) await queryRunner.release();
    }
  }
}
