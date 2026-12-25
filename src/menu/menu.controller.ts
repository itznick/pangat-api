import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { UpdateCategoryDto } from './dto/create-category.dto.js';
import { MenuService } from './menu.service.js';
import { UpdateAvailabilityDto } from './dto/update-availability.dto.js';
import { UpdatePriceDto } from './dto/update-price.dto.js';
import { CreateItemDto, ImportMenuDto, UpdateItemDto } from './dto/create-item.dto.js';
import { CreateCategoryDto } from './dto/create-category.dto.js';
import { withMessage } from '../common/interceptors/response.interceptor.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { TenantGuard } from '../common/guards/tenant.guard.js';
import { FeatureGuard, RequireFeature } from '../common/guards/feature.guard.js';
import { UuidInputGuard } from '../common/guards/uuid-input.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { StaffRole } from '../common/enums/index.js';
import { matchTable } from '../tables/table-lookup.js';
import { sameSecret } from '../common/security/same-secret.js';
import { publicMenuCache } from '../common/cache/ttl-cache.js';

@Controller('menu')
export class MenuController {
  constructor(private readonly menuService: MenuService) {}

  /**
   * Public endpoint for diners scanning QR codes. With ?table= and the key from the QR code (?k=), `tableNumber` is the outlet's own name
   * for that table; otherwise it is null and `tableCheck` says why, so the guest hears about it before choosing food. Neither the
   * outlet's table list nor any key is ever sent.
   */
  @Get('public/:restaurantSlug')
  async getPublicMenu(@Param('restaurantSlug') restaurantSlug: string, @Query('table') table?: string, @Query('k') key?: string) {
    // 3 s cache + coalescing: a burst of QR scans costs one database read. Any write clears it (see main.ts).
    const cached = await publicMenuCache.wrap(restaurantSlug, () => this.menuService.getPublicMenu(restaurantSlug));
    const { tables, ...menu } = cached as Awaited<ReturnType<MenuService['getPublicMenu']>>;
    if (!table) return withMessage(menu, 'Public menu retrieved successfully');
    const found = matchTable(tables, table);
    const tableCheck = !found ? 'UNKNOWN_TABLE' : sameSecret(key, found.qrToken) ? 'OK' : 'WRONG_KEY';
    const data = { ...menu, tableNumber: tableCheck === 'OK' ? found!.tableNumber : null, tableCheck };
    return withMessage(data, 'Public menu retrieved successfully');
  }

  /**
   * Staff item list (the diner's source is GET /menu/public/:slug): signed-in staff of the outlet only.
   * Scoping by TenantGuard; the kitchen role needs it for the sold-out switch, floor staff for walk-in orders.
   */
  @Get('items')
  @UseGuards(JwtAuthGuard, RolesGuard, UuidInputGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF, StaffRole.STEWARD, StaffRole.CASHIER)
  async getAllItems(@Query('restaurantId') restaurantId?: string) {
    const items = await this.menuService.getAllItems(restaurantId);
    return withMessage(items, 'Menu items retrieved successfully');
  }

  /** Mark item available or out of stock: Allowed for Chefs, Managers, Owners */
  @Patch('items/:id/availability')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard, FeatureGuard)
  @RequireFeature('KDS', { forRoles: [StaffRole.CHEF] })
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER, StaffRole.CHEF)
  async updateAvailability(
    @Param('id') id: string,
    @Body() dto: UpdateAvailabilityDto,
    @Req() req: any,
  ) {
    const updated = await this.menuService.updateAvailability(id, dto.isAvailable, req?.user?.restaurantId, req?.user);
    return withMessage(
      updated,
      `Item marked as ${dto.isAvailable ? 'available' : 'sold out (out of stock)'}`,
    );
  }

  /** Update price: Allowed for Owners and Managers only */
  @Patch('items/:id/price')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async updatePrice(
    @Param('id') id: string,
    @Body() dto: UpdatePriceDto,
    @Req() req: any,
  ) {
    const updated = await this.menuService.updatePrice(id, dto.price, req?.user?.restaurantId, req?.user);
    return withMessage(updated, `Item price updated to ₹${dto.price}`);
  }

  /** Create menu item: Allowed for Owners and Managers */
  @Post('items')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async createItem(@Body() dto: CreateItemDto, @Req() req: any) {
    const item = await this.menuService.createItem(dto, req?.user);
    return withMessage(item, 'Menu dish created successfully');
  }

  /** Bulk menu entry from CSV text. Preview by default (dryRun); set dryRun:false to import. Owners and managers only. */
  @Post('import')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async importMenu(@Body() dto: ImportMenuDto, @Req() req: any) {
    const r = await this.menuService.importCsv(dto, req?.user);
    return withMessage(r, r.dryRun ? 'Preview ready. Nothing has been imported yet.' : `Imported ${r.summary.create} dish${r.summary.create === 1 ? '' : 'es'}.`);
  }

  /** Update menu item: Allowed for Owners and Managers */
  @Patch('items/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async updateItem(
    @Param('id') id: string,
    @Body() dto: UpdateItemDto,
    @Req() req: any,
  ) {
    const updated = await this.menuService.updateItem(id, dto, req?.user?.restaurantId, req?.user);
    return withMessage(updated, 'Menu item updated successfully');
  }

  /** Delete a dish (soft delete keeps order history): Owners and Managers */
  @Delete('items/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async removeItem(@Param('id') id: string, @Req() req: any) {
    await this.menuService.removeItem(id, req?.user?.restaurantId, req?.user);
    return withMessage({ id }, 'Menu item deleted successfully');
  }

  /** Rename / reorder a category: Owners and Managers */
  @Patch('categories/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async updateCategory(@Param('id') id: string, @Body() dto: UpdateCategoryDto, @Req() req: any) {
    const updated = await this.menuService.updateCategory(id, dto, req?.user?.restaurantId, req?.user);
    return withMessage(updated, 'Category updated successfully');
  }

  /** Create category: Allowed for Owners and Managers */
  @Post('categories')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async createCategory(@Body() dto: CreateCategoryDto, @Req() req: any) {
    const created = await this.menuService.createCategory(dto, req?.user);
    return withMessage(created, `Category '${created.name}' created successfully`);
  }

  /** Remove category: Allowed for Owners and Managers */
  @Delete('categories/:id')
  @UseGuards(JwtAuthGuard, RolesGuard, TenantGuard)
  @Roles(StaffRole.SUPER_OWNER, StaffRole.STORE_MANAGER)
  async removeCategory(@Param('id') id: string, @Req() req: any) {
    await this.menuService.removeCategory(id, req?.user?.restaurantId, req?.user);
    return withMessage({ id }, 'Category deleted successfully');
  }
}
