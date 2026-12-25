import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { StaffRole } from '../enums/index.js';
import { assertPlatformMerchantAccess } from './platform-merchant-access.js';
import { Restaurant } from '../../restaurants/entities/restaurant.entity.js';
import { Order } from '../../orders/entities/order.entity.js';
import { Table } from '../../tables/entities/table.entity.js';
import { MenuItem } from '../../menu/entities/menu-item.entity.js';
import { MenuCategory } from '../../menu/entities/menu-category.entity.js';
import { Ingredient } from '../../inventory/entities/ingredient.entity.js';
import { getOrgAccess, subscriptionBlockedError } from '../../subscriptions/subscription-access.js';
import { Recipe } from '../../inventory/entities/recipe.entity.js';

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly dataSource: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return await this.decide(context);
    } catch (err) {
      // An id that is not a UUID names nothing: the lookups below end at a uuid column, which refuses it with a database error
      if ((err as any)?.code === '22P02') throw new NotFoundException('Resource not found');
      throw err;
    }
  }

  private async decide(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    // Fail closed: Request must be authenticated
    if (!user) {
      throw new ForbiddenException('Access denied: Unauthenticated request');
    }

    // Platform Super Admin bypasses tenant scoping
    if (user.isPlatformAdmin === true || user.role === StaffRole.PLATFORM_SUPER_ADMIN) {
      assertPlatformMerchantAccess(user, request.method);
      return true;
    }

    const { params, query, body } = request;

    // Resolve explicit resource identifier from route parameters
    const explicitEntityId =
      params?.orderId ||
      params?.tableId ||
      params?.menuItemId ||
      params?.categoryId ||
      params?.id;

    let targetRestaurantId: string | null = null;

    // 1. If a resource ID is present in route params, ALWAYS resolve authorization
    // based on the actual database resource being accessed.
    if (explicitEntityId) {
      const entityId = String(explicitEntityId).trim();

      // Check Order
      const order = await this.dataSource.getRepository(Order).findOne({
        where: { id: entityId },
      });
      if (order) {
        targetRestaurantId = order.restaurantId;
      } else {
        // Check Table
        const table = await this.dataSource.getRepository(Table).findOne({
          where: { id: entityId },
        });
        if (table) {
          targetRestaurantId = table.restaurantId;
        } else {
          // Check MenuItem
          const menuItem = await this.dataSource.getRepository(MenuItem).findOne({
            where: { id: entityId },
          });
          if (menuItem) {
            targetRestaurantId = menuItem.restaurantId;
          } else {
            // Check MenuCategory
            const category = await this.dataSource.getRepository(MenuCategory).findOne({
              where: { id: entityId },
            });
            if (category) {
              targetRestaurantId = category.restaurantId;
            } else {
              // Check Ingredient
              const ingredient = await this.dataSource.getRepository(Ingredient).findOne({
                where: { id: entityId },
              });
              if (ingredient) {
                targetRestaurantId = ingredient.restaurantId;
              } else {
                // Check Recipe
                const recipe = await this.dataSource.getRepository(Recipe).findOne({
                  where: { id: entityId },
                });
                if (recipe) {
                  targetRestaurantId = recipe.restaurantId;
                } else {
                  // Check Restaurant itself
                  const rest = await this.dataSource.getRepository(Restaurant).findOne({
                    where: { id: entityId },
                  });
                  if (rest) {
                    targetRestaurantId = rest.id;
                  } else {
                    // If resource does not exist, fail with non-disclosing 404
                    throw new NotFoundException(`Resource with ID '${entityId}' not found`);
                  }
                }
              }
            }
          }
        }
      }
    }

    // 2. Every OTHER restaurant identifier the caller supplied (restaurantId in query or body, restaurantSlug in
    // query or body, :slug / :restaurantSlug in the path) must name the SAME outlet. Handlers act on whichever of
    // these they read, so letting any one of them differ from the one we authorise is a cross-tenant hole (T-015).
    const suppliedIds = [query?.restaurantId, body?.restaurantId]
      .filter((v) => v !== undefined && v !== null && v !== '')
      .map((v) => this.singleValue(v, 'restaurantId'));
    const suppliedSlugs = [query?.restaurantSlug, body?.restaurantSlug, params?.slug, params?.restaurantSlug]
      .filter((v) => v !== undefined && v !== null && v !== '')
      .map((v) => this.singleValue(v, 'restaurantSlug'));

    const resolvedIds = new Set<string>();
    if (targetRestaurantId) resolvedIds.add(targetRestaurantId);
    for (const id of suppliedIds) resolvedIds.add(id);
    for (const slug of suppliedSlugs) {
      const cleanSlug = slug.toLowerCase();
      const restaurant = await this.dataSource.getRepository(Restaurant).findOne({
        where: [{ slug: cleanSlug }, { slug }],
      });
      if (!restaurant) {
        throw new NotFoundException(`Target restaurant '${slug}' not found`);
      }
      resolvedIds.add(restaurant.id);
    }

    if (resolvedIds.size > 1) {
      throw new ForbiddenException(
        'Tenant conflict: Target resource does not belong to the specified restaurant',
      );
    }
    if (!targetRestaurantId && resolvedIds.size === 1) {
      targetRestaurantId = [...resolvedIds][0];
    }

    // STRICT FAIL-CLOSED: Target restaurant must be definitively resolved
    if (!targetRestaurantId) {
      throw new ForbiddenException(
        'Access denied: Target restaurant context is required for this operation',
      );
    }

    // Verify authorized access to targetRestaurantId:
    // Staff (CHEF, CASHIER, STORE_MANAGER, STEWARD) strictly limited to their assigned restaurant
    if (user.restaurantId && user.restaurantId === targetRestaurantId) {
      await this.assertSubscriptionAllows(request, user.organizationId ?? null, targetRestaurantId);
      request.tenantRestaurantId = targetRestaurantId;
      return true;
    }

    // Organization Super Owner (SUPER_OWNER) can access any outlet in their organization
    if (user.role === StaffRole.SUPER_OWNER && user.organizationId) {
      const targetRest = await this.dataSource.getRepository(Restaurant).findOne({
        where: { id: targetRestaurantId },
      });
      if (targetRest && targetRest.organizationId === user.organizationId) {
        await this.assertSubscriptionAllows(request, targetRest.organizationId, targetRestaurantId);
        request.tenantRestaurantId = targetRestaurantId;
        return true;
      }
    }

    // Fail closed with 403 Forbidden
    throw new ForbiddenException(
      'Access denied: You do not have permission to access records for this restaurant',
    );
  }

  /** A repeated query key (?restaurantId=a&restaurantId=b) arrives as an array; refuse it instead of guessing. */
  private singleValue(value: unknown, name: string): string {
    if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
      throw new ForbiddenException(`Tenant conflict: '${name}' must be supplied once`);
    }
    return String(value).trim();
  }

  /**
   * An organization whose trial / billing period (plus grace) has lapsed may still look at its data and finish
   * orders already in flight, but cannot create or change things until it renews.
   */
  private async assertSubscriptionAllows(request: any, organizationId: string | null, restaurantId: string) {
    const method = String(request.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    const path: string = String(request.originalUrl || request.url || '').split('?')[0];
    // Closing out live service stays possible: status changes, payments, cancellations, refunds, table status
    if (/\/orders\/[^/]+\/(status|regress-status|mark-paid|cancel|refund)$/.test(path)) return;
    if (/\/tables\/[^/]+\/status$/.test(path)) return;

    let orgId = organizationId;
    if (!orgId) {
      orgId = (await this.dataSource.getRepository(Restaurant).findOne({ where: { id: restaurantId } }))?.organizationId ?? null;
    }
    if (!orgId) return;
    const access = await getOrgAccess(this.dataSource, orgId);
    if (access.blocked) throw subscriptionBlockedError(access.reason || 'Subscription inactive');
  }
}
