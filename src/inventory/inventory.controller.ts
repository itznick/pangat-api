// ─────────────────────────────────────────────────────────────────────────────
// src/inventory/inventory.controller.ts
// ─────────────────────────────────────────────────────────────────────────────

import { FeatureGuard, RequireFeature } from '../common/guards/feature.guard.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InventoryService } from './inventory.service.js';
import { CreateIngredientDto } from './dto/create-ingredient.dto.js';
import { UpdateIngredientDto } from './dto/update-ingredient.dto.js';
import { AdjustStockDto } from './dto/adjust-stock.dto.js';
import { ReceiveStockDto } from './dto/receive-stock.dto.js';
import { StockMovementQueryDto } from './dto/stock-movement-query.dto.js';
import { Ingredient } from './entities/ingredient.entity.js';
import { Recipe } from './entities/recipe.entity.js';
import { CreateRecipeDto } from './dto/create-recipe.dto.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { TenantGuard } from '../common/guards/tenant.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { StaffRole } from '../common/enums/index.js';
import { withMessage } from '../common/interceptors/response.interceptor.js';

/** Purchase costs are for the people who buy stock: the kitchen sees quantities only. */
function hideCostFor<T extends object>(user: any, ingredient: T): T {
  if (user?.role !== StaffRole.CHEF || user?.isPlatformAdmin) return ingredient;
  const { costPerUnit: _cost, ...rest } = ingredient as T & { costPerUnit?: unknown };
  return rest as T;
}
/** The same for rows that carry their ingredient inside (ledger movements, recipe lines). */
const hideNestedCostFor = <T extends { ingredient?: object }>(user: any, row: T): T =>
  row.ingredient ? { ...row, ingredient: hideCostFor(user, row.ingredient) } : row;
const hideRecipeCostFor = (user: any, recipe: Recipe): Recipe =>
  ({ ...recipe, ingredients: (recipe.ingredients ?? []).map((line) => hideNestedCostFor(user, line)) });

@Controller('inventory')
@UseGuards(JwtAuthGuard, RolesGuard, TenantGuard, FeatureGuard)
@RequireFeature('INVENTORY')
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  /**
   * List all ingredients for the authorized outlet.
   * Access (T-046): owner and manager manage stock; the kitchen reads stock, alerts, movements and recipes but not purchase costs;
   * floor staff and cashiers have no inventory access.
   */
  @Get('ingredients')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async findAllIngredients(
    @Query('restaurantId') restaurantId: string,
    @Query('activeOnly') activeOnly?: string,
    @Req() req?: any,
  ) {
    const isOnlyActive = activeOnly === 'true' || activeOnly === '1';
    const ingredients = await this.inventoryService.findAllIngredients(restaurantId, isOnlyActive);
    return withMessage(ingredients.map((i) => hideCostFor(req?.user, i)), 'Ingredients retrieved successfully');
  }

  /**
   * Create an ingredient with initial opening stock.
   */
  @Post('ingredients')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async createIngredient(
    @Body() dto: CreateIngredientDto,
    @Req() req: any,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    const ingredient = await this.inventoryService.createIngredient(
      dto.restaurantId,
      dto,
      req?.user,
      idempotencyKey,
    );
    return withMessage(ingredient, `Ingredient '${ingredient.name}' created successfully`);
  }

  /**
   * View ingredient details.
   */
  @Get('ingredients/:id')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async findIngredient(
    @Param('id') id: string,
    @Query('restaurantId') restaurantId?: string,
    @Req() req?: any,
  ) {
    const ingredient = await this.inventoryService.findIngredientById(id, restaurantId);
    return withMessage(hideCostFor(req?.user, ingredient), 'Ingredient retrieved successfully');
  }

  /**
   * Update ingredient metadata (reorder thresholds, unit, cost).
   */
  @Patch('ingredients/:id')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async updateIngredient(
    @Param('id') id: string,
    @Query('restaurantId') restaurantId: string,
    @Body() dto: UpdateIngredientDto,
    @Req() req: any,
  ) {
    const ingredient = await this.inventoryService.updateIngredient(id, restaurantId, dto, req?.user);
    return withMessage(ingredient, `Ingredient '${ingredient.name}' updated successfully`);
  }

  /**
   * Manual stock adjustment with mandatory audit reason.
   */
  @Post('ingredients/:id/adjust')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async adjustStock(
    @Param('id') id: string,
    @Query('restaurantId') restaurantId: string,
    @Body() dto: AdjustStockDto,
    @Req() req: any,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    const result = await this.inventoryService.adjustStock(
      id,
      restaurantId,
      dto,
      req?.user,
      idempotencyKey,
    );
    return withMessage(result, 'Stock adjusted and movement recorded successfully');
  }

  /**
   * Batch receive stock from supplier delivery invoice.
   */
  @Post('receive')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async receiveStock(
    @Body() dto: ReceiveStockDto,
    @Req() req: any,
    @Headers('x-idempotency-key') idempotencyKey?: string,
  ) {
    const result = await this.inventoryService.receiveStock(
      dto.restaurantId,
      dto,
      req?.user,
      idempotencyKey,
    );
    return withMessage(result, `Received ${result.receivedMovements.length} items into inventory`);
  }

  /**
   * Audited stock movements ledger.
   */
  @Get('movements')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async findMovements(
    @Query('restaurantId') restaurantId: string,
    @Query() query: StockMovementQueryDto,
    @Req() req?: any,
  ) {
    const movements = await this.inventoryService.findStockMovements(restaurantId, query);
    return withMessage({ ...movements, items: movements.items.map((m) => hideNestedCostFor(req?.user, m)) }, 'Stock movements retrieved successfully');
  }

  /**
   * Active low-stock and out-of-stock warnings.
   */
  @Get('alerts')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async getAlerts(@Query('restaurantId') restaurantId: string, @Req() req?: any) {
    const alerts = await this.inventoryService.getLowStockAlerts(restaurantId);
    const hide = (i: Ingredient) => hideCostFor(req?.user, i);
    return withMessage({ ...alerts, outOfStock: alerts.outOfStock.map(hide), lowStock: alerts.lowStock.map(hide) }, 'Inventory alerts retrieved successfully');
  }

  /**
   * List all active recipes in the authorized outlet.
   */
  @Get('recipes')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async findAllRecipes(@Query('restaurantId') restaurantId: string, @Req() req?: any) {
    const recipes = await this.inventoryService.findAllRecipes(restaurantId);
    return withMessage(recipes.map((r) => hideRecipeCostFor(req?.user, r)), 'Recipes retrieved successfully');
  }

  /**
   * Find active recipe for a specific menu item.
   */
  @Get('recipes/menu-item/:menuItemId')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async findRecipeByMenuItem(
    @Param('menuItemId') menuItemId: string,
    @Query('restaurantId') restaurantId: string,
    @Req() req?: any,
  ) {
    const recipe = await this.inventoryService.findRecipeByMenuItem(restaurantId, menuItemId);
    return withMessage(hideRecipeCostFor(req?.user, recipe), 'Recipe retrieved successfully');
  }

  /**
   * Create or update recipe for a menu item.
   */
  @Post('recipes')
  // Recipes decide how much stock every sale deducts, so changing them is a management decision, not a kitchen one
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async upsertRecipe(
    @Query('restaurantId') restaurantId: string,
    @Body() dto: CreateRecipeDto,
    @Req() req: any,
  ) {
    const recipe = await this.inventoryService.upsertRecipe(restaurantId, dto, req?.user);
    return withMessage(recipe, 'Recipe saved successfully');
  }

  /**
   * Remove a dish's recipe so it stops deducting stock (T-064). Same people who may change recipes.
   */
  @Delete('recipes/menu-item/:menuItemId')
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async removeRecipe(
    @Param('menuItemId') menuItemId: string,
    @Query('restaurantId') restaurantId: string,
    @Req() req: any,
  ) {
    const result = await this.inventoryService.removeRecipe(restaurantId, menuItemId, req?.user);
    return withMessage(result, 'Recipe removed. This dish no longer deducts stock.');
  }
}
