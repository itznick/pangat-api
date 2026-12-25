import {
  Optional,
  Injectable,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  Logger,
  HttpException,
  HttpStatus,
  ForbiddenException,
  ConflictException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, MoreThan } from 'typeorm';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { createHash, timingSafeEqual } from 'crypto';
import { BCRYPT_COST } from '../common/security/passwords.js';
import { ConfigService } from '@nestjs/config';
import { Staff } from './entities/staff.entity.js';
import { LoginDto } from './dto/login.dto.js';
import { OnboardDto } from './dto/onboard.dto.js';
import { SetupSuperAdminDto } from './dto/setup-super-admin.dto.js';
import { StaffRole, TableStatus } from '../common/enums/index.js';
import { Organization } from '../organizations/entities/organization.entity.js';
import { Restaurant } from '../restaurants/entities/restaurant.entity.js';
import { Table } from '../tables/entities/table.entity.js';
import { MenuCategory } from '../menu/entities/menu-category.entity.js';
import { MenuItem } from '../menu/entities/menu-item.entity.js';
import { clearLoginDeviceLocks, loginDeviceKey, loginDeviceLimiter } from './login-device-locks.js';
import { AttemptLimiter } from '../common/security/attempt-limiter.js';
import { EmailDeliveryService } from '../common/services/email-delivery.service.js';
import { OtpService } from '../common/services/otp.service.js';
import { assertPasswordAllowed } from '../common/security/password-policy.js';
import { TwoFactorService } from './two-factor.service.js';
import { AuditService } from '../audit/audit.service.js';
import { PlatformAuditService } from '../platform/audit.service.js';
import { currentRequest } from '../common/request-context.js';
import { renderEmail } from '../common/services/email-template.js';
import { decideFeature, ensureTrial, featureError, getOrgAccess, resolveTrialPlan, subscriptionBlockedError } from '../subscriptions/subscription-access.js';
import { assertInitialTablesFit, assertSeatsFit, isSystemAccountEmail, resolveInitialTables } from '../subscriptions/capacity.js';
import { recordLoginEvent, LoginMeta } from '../platform/login-events.js';
import { canListOutlets, resolvePlatformPermissions } from '../platform/permissions.js';
import { accountBlockedError, getOrgLifecycle, maintenanceError } from '../platform/org-status.js';
import { getSetting, isMaintenanceActive } from '../platform/settings.service.js';
import { isUuidShaped, UUID_SLUG_MESSAGE } from '../common/security/outlet-slug.js';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(Staff)
    private readonly staffRepo: Repository<Staff>,
    private readonly jwtService: JwtService,
    private readonly dataSource: DataSource,
    private readonly emailDeliveryService: EmailDeliveryService,
    private readonly configService: ConfigService,
    private readonly otpService: OtpService,
    @Optional() private readonly auditService?: AuditService,
    @Optional() private readonly platformAudit?: PlatformAuditService,
    @Optional() private readonly twoFactor?: TwoFactorService,
  ) {}

  /**
   * Account-security events (password changed/reset, sessions revoked, profile changed). Restaurant staff go to the restaurant audit
   * log, platform administrators to the platform audit log. Pass the transaction's manager to save the record with the change.
   */
  private async auditAccount(staff: Staff, action: string, summary: string, metadata: Record<string, any> | null = null, em?: EntityManager) {
    const isAdmin = Boolean(staff.isPlatformAdmin || staff.role === StaffRole.PLATFORM_SUPER_ADMIN);
    if (isAdmin) {
      const ctx = currentRequest();
      await this.platformAudit?.record(
        { id: staff.id, name: staff.name, email: staff.email, role: staff.platformRole || staff.role, ip: ctx?.ip ?? null, userAgent: ctx?.userAgent ?? null },
        { action: `ADMIN_${action}`, category: 'SECURITY', entityType: 'platform_admin', entityId: staff.id, entityLabel: staff.email, summary },
      );
      return;
    }
    await this.auditService?.record({
      restaurantId: staff.restaurantId, organizationId: staff.organizationId, entityType: 'ACCOUNT', entityId: staff.id, action,
      staffId: staff.id, staffName: staff.name, staffRole: staff.role, staffEmail: staff.email, metadata: { summary, ...(metadata ?? {}) },
    }, em);
  }

  /**
   * Platform administrators can open every restaurant's data, so their sessions are short (8 hours by default, ADMIN_JWT_EXPIRATION).
   * Restaurant staff keep the configured lifetime (JWT_EXPIRATION): a kitchen tablet must not be signed out mid-service.
   */
  private signToken(payload: Record<string, unknown>, isPlatformAdmin: boolean): string {
    return isPlatformAdmin
      ? this.jwtService.sign(payload, { expiresIn: (process.env.ADMIN_JWT_EXPIRATION || '8h') as any })
      : this.jwtService.sign(payload);
  }

  /** Constant-time comparison so the bootstrap secret cannot be recovered by timing guesses. */
  private static safeEqual(a: string, b: string): boolean {
    const ha = createHash('sha256').update(a).digest();
    const hb = createHash('sha256').update(b).digest();
    return timingSafeEqual(ha, hb);
  }

  /**
   * First-run provisioning of a platform administrator.
   *
   *  - The bootstrap secret only works while NO platform administrator exists. After that, administrators are managed
   *    from Users & access (RBAC, audited); the secret can no longer mint or alter accounts.
   *  - It never touches an existing account: a restaurant user is never promoted and nobody's password is overwritten.
   *  - Recovery when every administrator is locked out: set PLATFORM_BOOTSTRAP_ALLOW_RESET=true for one restart to let
   *    the secret reset the password of an EXISTING platform administrator (sessions are signed out), then unset it.
   */
  async setupPlatformAdmin(
    dto: SetupSuperAdminDto,
    caller?: { role?: string; isPlatformAdmin?: boolean },
    bootstrapSecret?: string,
  ) {
    const configuredSecret = (this.configService.get<string>('PLATFORM_BOOTSTRAP_SECRET') ?? '').trim();
    const isTrustedBootstrap = Boolean(
      configuredSecret.length >= 16 && bootstrapSecret && AuthService.safeEqual(bootstrapSecret.trim(), configuredSecret),
    );

    const isAuthorizedAdmin = Boolean(
      caller && (caller.role === StaffRole.PLATFORM_SUPER_ADMIN || caller.isPlatformAdmin === true),
    );

    if (!isTrustedBootstrap && !isAuthorizedAdmin) {
      throw new UnauthorizedException(
        'Unauthorized: Platform admin provisioning requires authorized administrative credentials or trusted bootstrap secret',
      );
    }

    const { name, email, password, phone } = dto;
    const cleanEmail = email.trim().toLowerCase();

    const existing = await this.staffRepo.findOne({ where: { email: cleanEmail } });

    // Secret-only callers are limited to first-run setup (or the explicit, opt-in recovery below).
    if (!isAuthorizedAdmin) {
      const adminCount = await this.staffRepo.count({ where: { isPlatformAdmin: true } });
      if (adminCount > 0) {
        const recovery = process.env.PLATFORM_BOOTSTRAP_ALLOW_RESET === 'true';
        if (!(recovery && existing?.isPlatformAdmin)) {
          this.logger.warn(`Rejected bootstrap request for ${cleanEmail}: a platform administrator already exists`);
          throw new ForbiddenException(
            'The platform is already set up. Manage administrators from Users & access in the control centre.',
          );
        }
      }
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);

    if (existing) {
      // Never convert or overwrite a restaurant account. Only a platform admin can be reset, and only in recovery mode.
      if (!existing.isPlatformAdmin) {
        throw new ConflictException('That email already belongs to a restaurant account and cannot be used for a platform administrator');
      }
      if (isAuthorizedAdmin || process.env.PLATFORM_BOOTSTRAP_ALLOW_RESET !== 'true') {
        throw new ConflictException('A platform administrator with that email already exists');
      }
      existing.passwordHash = passwordHash;
      existing.passwordChangedAt = new Date(); // signs out every existing session
      existing.failedLoginCount = 0;
      existing.lockedUntil = null;
      const updated = await this.staffRepo.save(existing);
      this.logger.warn(`Platform administrator ${updated.email} was reset through the bootstrap recovery path`);
      return { id: updated.id, name: updated.name, email: updated.email, role: updated.role, isPlatformAdmin: updated.isPlatformAdmin, action: 'RESET' };
    }

    const admin = this.staffRepo.create({
      name: name.trim(),
      email: cleanEmail,
      passwordHash,
      phone: phone ? phone.trim() : null,
      role: StaffRole.PLATFORM_SUPER_ADMIN,
      isPlatformAdmin: true,
      organizationId: null,
      restaurantId: null,
    });

    const saved = await this.staffRepo.save(admin);
    return {
      id: saved.id,
      name: saved.name,
      email: saved.email,
      role: saved.role,
      isPlatformAdmin: saved.isPlatformAdmin,
      action: 'CREATED',
    };
  }

  /** Invalidate every token issued so far for this staff member. */
  async revokeSessions(staffId: string) {
    const staff = await this.staffRepo.findOne({ where: { id: staffId } });
    await this.staffRepo.manager.transaction(async (em) => {
      await em.getRepository(Staff).update({ id: staffId }, { passwordChangedAt: new Date() });
      if (staff) await this.auditAccount(staff, 'SESSIONS_REVOKED', 'Signed out of every device', null, em);
    });
  }

  /** Failed password attempts before the account is locked, and for how long. */
  private static get MAX_FAILED_LOGINS() {
    return Number(getSetting<number>('security.maxFailedLogins') ?? 5);
  }
  private static get LOCK_MINUTES() {
    return Number(getSetting<number>('security.lockoutMinutes') ?? 15);
  }
  /**
   * Wrong-password lockout is counted per account AND per client address (T-021): someone who only knows an owner's email can
   * lock out their own device, not the owner's. A much higher account-wide limit (stored on the account) still stops a guessing
   * attack spread over many addresses.
   */
  private static get ACCOUNT_WIDE_MAX_FAILED_LOGINS() {
    return AuthService.MAX_FAILED_LOGINS * 10;
  }
  /** Shared with Super Admin's Users list and Unlock, and with every password reset (T-075). */
  private loginLimiter(): AttemptLimiter {
    return loginDeviceLimiter(AuthService.MAX_FAILED_LOGINS, AuthService.LOCK_MINUTES);
  }
  /** Per outlet+client limiter for kitchen PIN guessing (4-6 digit PINs are brute-forceable without it). */
  private readonly pinLimiter = new AttemptLimiter(5, 15 * 60_000, 15 * 60_000);
  private readonly pinOutletLimiter = new AttemptLimiter(40, 15 * 60_000, 15 * 60_000);
  /** Constant-cost dummy hash so unknown emails take as long as wrong passwords (no user enumeration by timing). */
  private static readonly DUMMY_HASH = bcrypt.hashSync('pangat-dummy-password', BCRYPT_COST);

  async login(loginDto: LoginDto, meta: LoginMeta = {}) {
    const { email, password } = loginDto;
    if (!email || !password) {
      throw new BadRequestException('Please provide your email and password');
    }
    const cleanEmail = email.trim().toLowerCase();
    const staff = await this.staffRepo
      .createQueryBuilder('s')
      .where('LOWER(s.email) = :email', { email: cleanEmail })
      .getOne();

    if (!staff) {
      await bcrypt.compare(password, AuthService.DUMMY_HASH);
      await recordLoginEvent(this.dataSource, { email: cleanEmail, success: false, reason: 'UNKNOWN_EMAIL' }, meta);
      throw new UnauthorizedException('Invalid email or password');
    }
    const staffIsAdmin = Boolean(staff.role === StaffRole.PLATFORM_SUPER_ADMIN || staff.isPlatformAdmin);
    const logFail = (reason: string) =>
      recordLoginEvent(this.dataSource, { staffId: staff.id, email: cleanEmail, success: false, reason, isPlatformAdmin: staffIsAdmin, organizationId: staff.organizationId, name: staff.name, role: staff.platformRole || staff.role }, meta);
    if (staff.isActive === false) {
      await logFail('DEACTIVATED');
      throw new UnauthorizedException('This account has been deactivated. Contact your outlet owner.');
    }
    const clientKey = loginDeviceKey(staff.id, meta.ip);
    const clientWait = this.loginLimiter().retryAfterSeconds(clientKey);
    const accountWaitMs = staff.lockedUntil ? staff.lockedUntil.getTime() - Date.now() : 0;
    if (clientWait > 0 || accountWaitMs > 0) {
      await logFail(accountWaitMs > 0 ? 'LOCKED' : 'LOCKED_CLIENT');
      const mins = Math.max(1, Math.ceil(Math.max(clientWait * 1000, accountWaitMs) / 60_000));
      throw new HttpException(
        `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'} or reset your password.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const isMatch = await bcrypt.compare(password, staff.passwordHash);
    if (!isMatch) {
      await logFail('WRONG_PASSWORD');
      this.loginLimiter().fail(clientKey);
      const failed = (staff.failedLoginCount || 0) + 1;
      const lock = failed >= AuthService.ACCOUNT_WIDE_MAX_FAILED_LOGINS;
      await this.staffRepo.update(staff.id, {
        failedLoginCount: lock ? 0 : failed,
        lockedUntil: lock ? new Date(Date.now() + AuthService.LOCK_MINUTES * 60_000) : null,
      });
      throw new UnauthorizedException('Invalid email or password');
    }
    this.loginLimiter().succeed(clientKey);
    // Platform controls: a suspended restaurant or maintenance mode stops restaurant users here; platform admins are exempt
    if (!staffIsAdmin) {
      if (isMaintenanceActive()) {
        await logFail('MAINTENANCE');
        throw maintenanceError(String(getSetting('operations.maintenanceMessage') || 'Pangat is under maintenance.'));
      }
      let lifeOrg = staff.organizationId;
      if (!lifeOrg && staff.restaurantId) {
        lifeOrg = (await this.dataSource.query('SELECT organization_id FROM restaurants WHERE id = $1', [staff.restaurantId]))[0]?.organization_id ?? null;
      }
      if (lifeOrg) {
        const life = await getOrgLifecycle(this.dataSource, lifeOrg);
        if (life.status !== 'ACTIVE') {
          await logFail(`ACCOUNT_${life.status}`);
          throw accountBlockedError(life.status);
        }
      }
    }
    // Authenticator-app second factor: strongest option, used whenever the person has switched it on
    if (staff.totpEnabled && this.twoFactor) {
      if (!loginDto.totp) return { totpRequired: true as const, message: 'Enter the 6-digit code from your authenticator app (or a recovery code).' };
      if (!(await this.twoFactor.verifyLogin(staff, loginDto.totp))) {
        await logFail('WRONG_TOTP');
        throw new UnauthorizedException('That code is wrong or has expired.');
      }
    }
    // Second factor for platform admins (opt-in). Only enforced while a code can really be delivered, so a missing
    // email provider can never lock every administrator out; the setting's help text says so.
    if (staffIsAdmin && !staff.totpEnabled && getSetting<boolean>('security.adminLoginOtp') === true) {
      if (process.env.ADMIN_LOGIN_OTP_DISABLED === 'true') {
        // Break-glass for when the mail provider is down or the admin's email is not a real inbox
        this.logger.warn('ADMIN_LOGIN_OTP_DISABLED=true: platform admin sign-in code is being skipped');
      } else if (!this.otpService.canDeliver()) {
        this.logger.warn('security.adminLoginOtp is on but no email provider is configured: sign-in code skipped');
      } else if (!loginDto.otp) {
        const sent = await this.otpService.issue('LOGIN', staff.email, staff.name);
        if (!sent) throw new HttpException('We could not email your sign-in code. Try again shortly.', HttpStatus.SERVICE_UNAVAILABLE);
        return { otpRequired: true as const, message: 'We emailed you a 6-digit code. Enter it to finish signing in.' };
      } else if (!(await this.otpService.verify('LOGIN', staff.email, loginDto.otp))) {
        await logFail('WRONG_OTP');
        throw new UnauthorizedException('That code is wrong or has expired. Request a new one.');
      }
    }
    await this.staffRepo.update(staff.id, { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() });
    await recordLoginEvent(this.dataSource, { staffId: staff.id, email: cleanEmail, success: true, isPlatformAdmin: staffIsAdmin, organizationId: staff.organizationId, name: staff.name, role: staff.platformRole || staff.role }, meta);

    let organization: Organization | null = null;
    let outlets: Restaurant[] = [];

    // Security: Do NOT automatically promote users based on email domain or hardcoded emails.
    // Privileges must be granted exclusively through explicit, authorized provisioning.
    const isPlatformAdmin = Boolean(
      staff.role === StaffRole.PLATFORM_SUPER_ADMIN || staff.isPlatformAdmin,
    );

    // Only roles that may see restaurants get the list (outlet rows carry UPI IDs, phone numbers and emails)
    if (isPlatformAdmin && canListOutlets(resolvePlatformPermissions(staff.platformRole, staff.platformPermissions))) {
      outlets = await this.dataSource.getRepository(Restaurant).find({
        order: { createdAt: 'ASC' },
      });
    }

    if (staff.organizationId) {
      organization = await this.dataSource.getRepository(Organization).findOne({
        where: { id: staff.organizationId },
      });
      if (!isPlatformAdmin) {
        outlets = await this.dataSource.getRepository(Restaurant).find({
          where: { organizationId: staff.organizationId },
          order: { createdAt: 'ASC' },
        });
      }
    } else if (staff.restaurantId) {
      const rest = await this.dataSource.getRepository(Restaurant).findOne({
        where: { id: staff.restaurantId },
      });
      if (rest) {
        if (!isPlatformAdmin) {
          outlets = [rest];
        }
        if (rest.organizationId) {
          organization = await this.dataSource.getRepository(Organization).findOne({
            where: { id: rest.organizationId },
          });
        }
      }
    } else if (!isPlatformAdmin) {
      // Check if user is organization owner
      const orgByOwner = await this.dataSource.getRepository(Organization).findOne({
        where: { ownerId: staff.id },
      });
      if (orgByOwner) {
        organization = orgByOwner;
        staff.organizationId = orgByOwner.id;
        await this.staffRepo.update(staff.id, { organizationId: orgByOwner.id });
        outlets = await this.dataSource.getRepository(Restaurant).find({
          where: { organizationId: orgByOwner.id },
          order: { createdAt: 'ASC' },
        });
      }
    }

    if (outlets.length === 0 && staff.email && !isPlatformAdmin) {
      const byEmail = await this.dataSource.getRepository(Restaurant).find({
        where: { email: staff.email.trim().toLowerCase() },
        order: { createdAt: 'ASC' },
      });
      if (byEmail.length > 0) {
        outlets = byEmail;
      }
    }

    const payload = {
      sub: staff.id,
      email: staff.email,
      role: staff.role,
      isPlatformAdmin,
      organizationId: staff.organizationId,
      restaurantId: staff.restaurantId,
    };

    return {
      accessToken: this.signToken(payload, isPlatformAdmin),
      user: {
        id: staff.id,
        name: staff.name,
        email: staff.email,
        role: staff.role,
        isPlatformAdmin,
        platformRole: isPlatformAdmin ? staff.platformRole || 'OWNER' : null,
        platformPermissions: isPlatformAdmin ? resolvePlatformPermissions(staff.platformRole, staff.platformPermissions) : [],
        organizationId: staff.organizationId,
        restaurantId: staff.restaurantId,
        mustChangePassword: Boolean(staff.mustChangePassword),
        totpEnabled: Boolean(staff.totpEnabled),
        mustEnrollTotp: Boolean(isPlatformAdmin && !staff.totpEnabled && getSetting<boolean>('security.adminTotpRequired') === true),
        restaurantSlug: outlets[0]?.slug || null,
        organizationName: organization?.name || null,
      },
      organization,
      outlets,
    };
  }

  /**
   * Kitchen station sign-in. A station PIN belongs to ONE outlet's kitchen (CHEF) account:
   *  - the outlet slug is mandatory (a PIN is never matched across tenants),
   *  - only CHEF accounts can sign in this way (a manager's / owner's PIN can never open a privileged session),
   *  - PINs are stored hashed (legacy plain-text PINs are upgraded on the first successful sign-in),
   *  - repeated failures from one client, or against one outlet, are locked out.
   */
  async kdsPinLogin(dto: { pinCode: string; outletSlug?: string; station?: string }, clientIp = 'unknown') {
    // This route's body is not a validated DTO class: a number, an object or no body at all must be refused below, not crash here
    const cleanPin = typeof dto?.pinCode === 'string' ? dto.pinCode.trim() : '';
    const cleanSlug = typeof dto?.outletSlug === 'string' ? dto.outletSlug.trim().toLowerCase() : '';

    if (!/^\d{4,6}$/.test(cleanPin)) {
      throw new BadRequestException('Enter your 4 to 6 digit station PIN');
    }
    if (!cleanSlug) {
      throw new BadRequestException('Outlet slug is required for kitchen sign-in');
    }

    const clientKey = `${cleanSlug}|${clientIp}`;
    const wait = Math.max(this.pinLimiter.retryAfterSeconds(clientKey), this.pinOutletLimiter.retryAfterSeconds(cleanSlug));
    if (wait > 0) {
      throw new HttpException(
        `Too many wrong PIN attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const outlet = await this.dataSource.getRepository(Restaurant).findOne({ where: { slug: cleanSlug } });
    const stations = outlet
      ? await this.staffRepo.find({
          where: { restaurantId: outlet.id, role: StaffRole.CHEF },
        })
      : [];

    let matched: Staff | null = null;
    for (const st of stations) {
      if (st.isActive === false) continue;
      if (st.pinHash) {
        if (await bcrypt.compare(cleanPin, st.pinHash)) {
          matched = st;
          break;
        }
      } else if (st.pinCode) {
        // Legacy plain-text PIN: compare in constant time, then upgrade to a hash
        const a = Buffer.from(st.pinCode);
        const b = Buffer.from(cleanPin);
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
          matched = st;
          break;
        }
      }
    }
    if (!stations.length) {
      await bcrypt.compare(cleanPin, AuthService.DUMMY_HASH); // keep timing similar when the outlet has no station
    }

    if (!matched || !outlet) {
      this.pinLimiter.fail(clientKey);
      this.pinOutletLimiter.fail(cleanSlug);
      throw new UnauthorizedException('Invalid station PIN for this outlet');
    }
    this.pinLimiter.succeed(clientKey);

    // The kitchen display is a plan feature: a correct PIN does not open it when the plan, a platform switch or an override says no
    if (outlet.organizationId) {
      const kds = await decideFeature(this.dataSource, outlet.organizationId, 'KDS');
      if (!kds.allowed) throw featureError('KDS', kds.reason);
      const access = await getOrgAccess(this.dataSource, outlet.organizationId);
      if (access.blocked) throw subscriptionBlockedError(access.reason || 'Subscription inactive'); // a lapsed subscription opens no new kitchen session
    }

    if (!matched.pinHash) {
      await this.staffRepo.update(matched.id, { pinHash: await bcrypt.hash(cleanPin, BCRYPT_COST), pinCode: null });
    }
    await this.staffRepo.update(matched.id, { lastLoginAt: new Date() });

    const payload = {
      sub: matched.id,
      email: matched.email,
      role: StaffRole.CHEF,
      isPlatformAdmin: false,
      organizationId: matched.organizationId,
      restaurantId: outlet.id,
    };

    return {
      accessToken: this.jwtService.sign(payload, { expiresIn: '16h' }),
      user: {
        id: matched.id,
        name: matched.name,
        email: matched.email,
        role: StaffRole.CHEF,
        isPlatformAdmin: false,
        organizationId: matched.organizationId,
        restaurantId: outlet.id,
        restaurantSlug: outlet.slug,
        organizationName: null,
      },
      organization: null,
      outlets: [outlet],
      outlet,
    };
  }

  /** Current user profile (fresh from the database, never from the token). */
  async me(userId: string) {
    const staff = await this.staffRepo.findOne({ where: { id: userId } });
    if (!staff) throw new UnauthorizedException('User account no longer exists');
    return {
      id: staff.id,
      name: staff.name,
      email: staff.email,
      phone: staff.phone,
      role: staff.role,
      isPlatformAdmin: Boolean(staff.isPlatformAdmin || staff.role === StaffRole.PLATFORM_SUPER_ADMIN),
      platformRole: staff.isPlatformAdmin || staff.role === StaffRole.PLATFORM_SUPER_ADMIN ? staff.platformRole || 'OWNER' : null,
      platformPermissions:
        staff.isPlatformAdmin || staff.role === StaffRole.PLATFORM_SUPER_ADMIN ? resolvePlatformPermissions(staff.platformRole, staff.platformPermissions) : [],
      organizationId: staff.organizationId,
      restaurantId: staff.restaurantId,
      mustChangePassword: Boolean(staff.mustChangePassword),
      totpEnabled: Boolean(staff.totpEnabled),
      lastLoginAt: staff.lastLoginAt,
    };
  }

  /** Update own name / phone. */
  async updateProfile(userId: string, dto: { name?: string; phone?: string }) {
    const staff = await this.staffRepo.findOne({ where: { id: userId } });
    if (!staff) throw new UnauthorizedException('User account no longer exists');
    const before = { name: staff.name, phoneSet: Boolean(staff.phone) };
    if (dto.name != null) staff.name = dto.name.trim().slice(0, 120) || staff.name;
    if (dto.phone !== undefined) staff.phone = dto.phone?.trim().slice(0, 30) || null;
    await this.staffRepo.manager.transaction(async (em) => {
      await em.getRepository(Staff).save(staff);
      await this.auditAccount(staff, 'PROFILE_UPDATED', 'Updated their name or phone number', { before, after: { name: staff.name, phoneSet: Boolean(staff.phone) } }, em);
    });
    return this.me(userId);
  }

  /** Change own password (requires the current one). Signs out every other session. */
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const staff = await this.staffRepo.findOne({ where: { id: userId } });
    if (!staff) throw new UnauthorizedException('User account no longer exists');
    if (!(await bcrypt.compare(currentPassword, staff.passwordHash))) {
      throw new BadRequestException('Current password is incorrect');
    }
    if (currentPassword === newPassword) {
      throw new BadRequestException('Choose a new password that differs from the current one');
    }
    assertPasswordAllowed(newPassword, staff);
    staff.mustChangePassword = false;
    staff.passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);
    staff.passwordChangedAt = new Date();
    staff.failedLoginCount = 0;
    staff.lockedUntil = null;
    await this.staffRepo.manager.transaction(async (em) => {
      await em.getRepository(Staff).save(staff);
      await this.auditAccount(staff, 'PASSWORD_CHANGED', 'Changed their own password; every other session was signed out', null, em);
    });
    clearLoginDeviceLocks(staff.id); // a new password ends every device lock on the account (T-075)
    // fresh token so the caller stays signed in on this device
    const payload = {
      sub: staff.id,
      email: staff.email,
      role: staff.role,
      isPlatformAdmin: Boolean(staff.isPlatformAdmin || staff.role === StaffRole.PLATFORM_SUPER_ADMIN),
      organizationId: staff.organizationId,
      restaurantId: staff.restaurantId,
    };
    return { accessToken: this.signToken(payload, Boolean(payload.isPlatformAdmin)), message: 'Password updated. Other devices were signed out.' };
  }

  /** Email verification on self-service sign-up: opt-in, and only enforced while a code can be delivered. */
  signupOtpRequired(): boolean {
    return getSetting<boolean>('security.signupEmailOtp') === true && this.otpService.canDeliver();
  }

  /** Public: email a verification code to someone about to sign up. Neutral response so it cannot be used to probe accounts. */
  async requestSignupOtp(email: string): Promise<{ required: boolean; message: string }> {
    const clean = (email || '').trim().toLowerCase();
    if (!this.signupOtpRequired()) return { required: false, message: 'Email verification is not required.' };
    const exists = await this.staffRepo.createQueryBuilder('s').where('LOWER(s.email) = :email', { email: clean }).getOne();
    if (!exists) {
      const sent = await this.otpService.issue('SIGNUP', clean);
      if (!sent) throw new HttpException('We could not send the code right now. Try again shortly.', HttpStatus.SERVICE_UNAVAILABLE);
    }
    return { required: true, message: 'If that email can be used for a new account, a 6-digit code is on its way.' };
  }

  /**
   * Programmatically provisions an entire multi-tenant hierarchy in a single QueryRunner transaction:
   * Organization -> Super Owner -> Restaurant Outlet -> Batch Tables -> Starter Menu Preset -> (Optional Store Manager)
   */
  async onboard(dto: OnboardDto) {
    if (getSetting<boolean>('general.selfSignupEnabled') === false) {
      throw new HttpException(
        { message: 'New restaurant sign-ups are currently closed. Please contact the Pangat team to get set up.', code: 'SIGNUP_CLOSED' },
        HttpStatus.FORBIDDEN,
      );
    }
    if (this.signupOtpRequired()) {
      if (!dto.emailOtp) throw new HttpException({ message: 'Enter the 6-digit code we emailed you to verify your email.', code: 'EMAIL_OTP_REQUIRED' }, HttpStatus.BAD_REQUEST);
      if (!(await this.otpService.verify('SIGNUP', dto.email, dto.emailOtp))) {
        throw new HttpException({ message: 'That code is wrong or has expired. Request a new one.', code: 'EMAIL_OTP_INVALID' }, HttpStatus.BAD_REQUEST);
      }
    }
    // The new organisation starts on the trial plan, so that plan's limits apply to what it creates right now:
    // the requested floor (indoor + outdoor together) and any store manager must fit before anything is written.
    const trialPlan = await resolveTrialPlan(this.dataSource);
    const initialTables = resolveInitialTables(trialPlan, { indoor: dto.indoorTableCount, outdoor: dto.outdoorTableCount }, { indoor: 12, outdoor: 4 });
    assertInitialTablesFit(initialTables, null);
    assertSeatsFit(trialPlan, dto.teamMode === 'with_team' && dto.storeManager?.email ? 1 : 0, null);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      dto.email = dto.email.trim().toLowerCase();
      dto.slug = dto.slug.trim().toLowerCase();
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(dto.slug)) {
        throw new BadRequestException('Outlet slug may only contain lowercase letters, numbers and hyphens');
      }
      if (isUuidShaped(dto.slug)) throw new BadRequestException(UUID_SLUG_MESSAGE);
      // 1. Check if email already registered (case-insensitive)
      const existingStaff = await queryRunner.manager
        .createQueryBuilder(Staff, 's')
        .where('LOWER(s.email) = :email', { email: dto.email })
        .getOne();
      if (existingStaff) {
        throw new BadRequestException('A user with this email address already exists');
      }

      // 2. Check if restaurant slug already taken
      const existingSlug = await queryRunner.manager.findOne(Restaurant, {
        where: { slug: dto.slug },
      });
      if (existingSlug) {
        throw new BadRequestException(`An outlet with the slug '${dto.slug}' already exists`);
      }

      // 3. Create Organization
      const org = queryRunner.manager.create(Organization, {
        name: dto.brandName,
      });
      const savedOrg = await queryRunner.manager.save(Organization, org);

      // 4. Create Super Owner Staff (Public onboarding creates only restaurant SUPER_OWNER, never platform admins)
      const passwordHash = await bcrypt.hash(dto.password, BCRYPT_COST);
      const superOwner = queryRunner.manager.create(Staff, {
        name: dto.ownerFullName,
        email: dto.email,
        passwordHash,
        role: StaffRole.SUPER_OWNER,
        isPlatformAdmin: false,
        organizationId: savedOrg.id,
        restaurantId: null, // Super owners manage all outlets
      });
      const savedSuperOwner = await queryRunner.manager.save(Staff, superOwner);

      // Link ownerId on Organization
      savedOrg.ownerId = savedSuperOwner.id;
      await queryRunner.manager.save(Organization, savedOrg);

      // 5. Create initial Restaurant outlet
      const outlet = queryRunner.manager.create(Restaurant, {
        name: dto.outletName,
        slug: dto.slug,
        branchArea: dto.branchArea || null,
        phone: dto.mobileNumber || null,
        email: dto.email || null,
        organizationId: savedOrg.id,
        upiVpa: dto.upiVpa ?? '',
        gstin: dto.gstin || null,
        gstPercentage: dto.gstPercentage ?? 5,
        isVegOnly: false,
        isActive: true,
        kdsNewOrderAlert: true,
        orderReadyChime: true,
        outOfStockNotification: true,
      });
      const savedOutlet = await queryRunner.manager.save(Restaurant, outlet);
      await this.auditService?.record({
        restaurantId: savedOutlet.id, organizationId: savedOrg.id, entityType: 'ORGANIZATION', entityId: savedOrg.id, action: 'ORGANIZATION_SIGNED_UP',
        staffId: savedSuperOwner.id, staffName: savedSuperOwner.name, staffRole: savedSuperOwner.role, staffEmail: savedSuperOwner.email,
        metadata: { brand: savedOrg.name, outlet: savedOutlet.name, slug: savedOutlet.slug, emailVerified: this.signupOtpRequired() },
      }, queryRunner.manager);

      // 6. Generate Batch Tables (Indoor & Outdoor)
      const indoorCount = initialTables.indoor;
      const outdoorCount = initialTables.outdoor;
      const createdTables: Table[] = [];

      for (let i = 1; i <= indoorCount; i++) {
        const tableNum = `T${String(i).padStart(2, '0')}`;
        const table = queryRunner.manager.create(Table, {
          restaurantId: savedOutlet.id,
          tableNumber: tableNum,
          status: TableStatus.VACANT,
          qrCodeUrl: `/r/${savedOutlet.slug}/t/${tableNum}`,
        });
        createdTables.push(table);
      }

      for (let i = 1; i <= outdoorCount; i++) {
        const tableNum = `OD${String(i).padStart(2, '0')}`;
        const table = queryRunner.manager.create(Table, {
          restaurantId: savedOutlet.id,
          tableNumber: tableNum,
          status: TableStatus.VACANT,
          qrCodeUrl: `/r/${savedOutlet.slug}/t/${tableNum}`,
        });
        createdTables.push(table);
      }

      const savedTables = await queryRunner.manager.save(Table, createdTables);

      // 7. Starter Menu Preset
      let menuItemsCount = 0;
      if (dto.menuPreset === 'pune_cafe' || !dto.menuPreset) {
        const catSnacks = await queryRunner.manager.save(
          MenuCategory,
          queryRunner.manager.create(MenuCategory, {
            restaurantId: savedOutlet.id,
            name: 'Nashta & Bites',
            sortOrder: 1,
          }),
        );
        const catChai = await queryRunner.manager.save(
          MenuCategory,
          queryRunner.manager.create(MenuCategory, {
            restaurantId: savedOutlet.id,
            name: 'Chai & Drinks',
            sortOrder: 2,
          }),
        );

        const items = [
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catSnacks.id,
            name: 'Puneri Misal Pav',
            description: 'Sprouted moth beans in fiery rassa topped with Pune farsan & chopped onions',
            price: 110,
            isVeg: true,
            isAvailable: true,
            imageUrl: '🌶️',
          }),
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catSnacks.id,
            name: 'Kanda Batata Poha',
            description: 'Flattened rice tempered with mustard, turmeric, soft potatoes, and crunchy peanuts',
            price: 50,
            isVeg: true,
            isAvailable: true,
            imageUrl: '🥣',
          }),
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catSnacks.id,
            name: 'Bun Maska & Brun',
            description: 'Fresh Irani bakery bun slathered with wholesome Amul white butter',
            price: 45,
            isVeg: true,
            isAvailable: true,
            imageUrl: '🍞',
          }),
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catChai.id,
            name: 'Special Masala Chai',
            description: 'Fresh brewed milk tea simmered with ginger, crushed cardamom, and lemongrass',
            price: 30,
            isVeg: true,
            isAvailable: true,
            imageUrl: '☕',
          }),
        ];
        await queryRunner.manager.save(MenuItem, items);
        menuItemsCount = items.length;
      } else if (dto.menuPreset === 'south_indian') {
        const catTiffin = await queryRunner.manager.save(
          MenuCategory,
          queryRunner.manager.create(MenuCategory, {
            restaurantId: savedOutlet.id,
            name: 'Tiffin Specials',
            sortOrder: 1,
          }),
        );
        const catBev = await queryRunner.manager.save(
          MenuCategory,
          queryRunner.manager.create(MenuCategory, {
            restaurantId: savedOutlet.id,
            name: 'Hot Brews',
            sortOrder: 2,
          }),
        );

        const items = [
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catTiffin.id,
            name: 'Crispy Masala Dosa',
            description: 'Golden roasted crepe stuffed with spiced potato masala, served with chutney & sambar',
            price: 120,
            isVeg: true,
            isAvailable: true,
            imageUrl: '🥞',
          }),
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catTiffin.id,
            name: 'Steamed Ghee Idli-Vada',
            description: 'Duo of fluffy steamed rice cakes and a crispy medu vada dunked in aromatic sambar',
            price: 80,
            isVeg: true,
            isAvailable: true,
            imageUrl: '🥟',
          }),
          queryRunner.manager.create(MenuItem, {
            restaurantId: savedOutlet.id,
            categoryId: catBev.id,
            name: 'Kumbakonam Degree Filter Coffee',
            description: 'Strong chicory-blend decoction frothed with boiling whole milk',
            price: 40,
            isVeg: true,
            isAvailable: true,
            imageUrl: '☕',
          }),
        ];
        await queryRunner.manager.save(MenuItem, items);
        menuItemsCount = items.length;
      }

      // 8. Optional Store Manager
      if (dto.teamMode === 'with_team' && dto.storeManager?.email) {
        const mgrEmail = dto.storeManager.email.trim().toLowerCase();
        if (isSystemAccountEmail(mgrEmail)) throw new BadRequestException('That email domain is reserved for system accounts.');
        if (!dto.storeManager.password || dto.storeManager.password.length < 8) {
          throw new BadRequestException('Store manager needs a password of at least 8 characters');
        }
        const clash = await queryRunner.manager
          .createQueryBuilder(Staff, 's')
          .where('LOWER(s.email) = :email', { email: mgrEmail })
          .getOne();
        if (clash) {
          throw new BadRequestException('A user with the store manager email already exists');
        }
        const mgr = queryRunner.manager.create(Staff, {
          name: dto.storeManager.name || 'Store Manager',
          email: mgrEmail,
          passwordHash: await bcrypt.hash(dto.storeManager.password, BCRYPT_COST),
          mustChangePassword: true,
          role: StaffRole.STORE_MANAGER,
          organizationId: savedOrg.id,
          restaurantId: savedOutlet.id,
        });
        await queryRunner.manager.save(Staff, mgr);
      }

      // 9. Kitchen station account (CHEF) owning the kitchen PIN, whatever the team mode
      if (dto.kitchenPin) {
        if (!/^\d{4,6}$/.test(dto.kitchenPin)) {
          throw new BadRequestException('Kitchen PIN must be 4 to 6 digits');
        }
        await queryRunner.manager.save(
          Staff,
          queryRunner.manager.create(Staff, {
            name: 'Kitchen Station',
            email: `kitchen.${savedOutlet.slug}@stations.pangat.app`,
            passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), BCRYPT_COST), // not usable for password login
            role: StaffRole.CHEF,
            organizationId: savedOrg.id,
            restaurantId: savedOutlet.id,
            pinHash: await bcrypt.hash(dto.kitchenPin, BCRYPT_COST),
          }),
        );
      }

      // Commit transaction cleanly
      await queryRunner.commitTransaction();
      await ensureTrial(this.dataSource, savedOrg.id).catch(() => undefined);
      await this.dataSource
        .query(`INSERT INTO platform_events (type, severity, title, detail, organization_id) VALUES ('NEW_RESTAURANT','INFO',$1,'Self-service sign-up',$2)`, [`New restaurant: ${savedOrg.name}`, savedOrg.id])
        .catch(() => undefined);

      // Sign JWT session token
      const payload = {
        sub: savedSuperOwner.id,
        email: savedSuperOwner.email,
        role: savedSuperOwner.role,
        organizationId: savedOrg.id,
        restaurantId: null,
      };
      const accessToken = this.jwtService.sign(payload);

      return {
        organization: savedOrg,
        superOwner: {
          id: savedSuperOwner.id,
          name: savedSuperOwner.name,
          email: savedSuperOwner.email,
          role: savedSuperOwner.role,
          organizationId: savedOrg.id,
          restaurantId: null,
          restaurantSlug: savedOutlet.slug,
        },
        outlet: savedOutlet,
        tables: savedTables,
        menuItemsCount,
        accessToken,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Secure Password Reset: Generates a cryptographically secure, single-use expiring token.
   * Dispatches via configured transactional email provider if available.
   * Returns a neutral response to prevent account enumeration.
   */
  async requestPasswordReset(email: string): Promise<{ success: boolean; message: string }> {
    const cleanEmail = (email || '').trim().toLowerCase();
    const staff = await this.staffRepo
      .createQueryBuilder('s')
      .where('LOWER(s.email) = :email', { email: cleanEmail })
      .andWhere('s.is_active = true')
      .getOne();

    let deliveryProvider = 'none';

    if (staff) {
      // Cryptographically secure 32-byte hex token
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      // Store deterministic SHA-256 hash with 1 hour expiration
      staff.resetTokenHash = tokenHash;
      staff.resetTokenExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
      await this.staffRepo.manager.transaction(async (em) => {
        await em.getRepository(Staff).save(staff);
        await this.auditAccount(staff, 'PASSWORD_RESET_REQUESTED', 'A password reset link was requested', null, em);
      });

      // Build reset URL strictly from validated environment configuration (preventing Host header poisoning)
      const frontendBaseUrl =
        this.configService.get<string>('FRONTEND_URL')?.split(',')[0]?.trim().replace(/\/+$/, '') ||
        'https://layerform.in';
      const resetUrl = `${frontendBaseUrl}/login?resetToken=${rawToken}`;

      const resetMail = renderEmail({
        preheader: 'Use this single-use link to choose a new password. It expires in 60 minutes.',
        heading: 'Reset your password',
        name: staff.name,
        paragraphs: ['We received a request to reset the password for your Pangat account. Choose a new one with the button below.'],
        button: { label: 'Reset password', url: resetUrl },
        note: 'This link works once and expires in 60 minutes. If you did not request a reset, you can ignore this email; your password stays the same.',
      });
      // Dispatch reset email with single-use raw token link
      const delivery = await this.emailDeliveryService.sendTransactionalEmail({
        to: staff.email,
        subject: 'Reset your Pangat password',
        htmlContent: resetMail.html,
        textContent: resetMail.text,
      });
      deliveryProvider = delivery.provider;
      const isDelivered = Boolean(delivery.delivered);

      // Safe operational alerts without leaking tokens, reset links, recipient addresses, or secrets
      if (!isDelivered && deliveryProvider !== 'none') {
        this.logger.warn(`Password reset email delivery failed (Provider: ${deliveryProvider})`);
      } else if (isDelivered) {
        this.logger.log(`Password reset email accepted by provider (${deliveryProvider})`);
      }
    }

    // Accurate and neutral public response preventing account enumeration
    // Identical response whether or not the account exists (the provider/delivery state would leak that)
    void deliveryProvider;
    return {
      success: true,
      message: 'If the email exists, a password reset link has been dispatched.',
    };
  }

  /**
   * Finalize password reset using single-use expiring token.
   * Hashes incoming token with SHA-256 and searches directly for the matching record.
   * Invalidates token upon successful reset.
   */
  async resetPassword(token: string, newPassword: string): Promise<{ success: boolean; message: string }> {
    if (!token || typeof token !== 'string') {
      throw new BadRequestException('Valid reset token is required');
    }

    const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');

    // Query specifically for the staff record holding this unexpired token hash
    const staff = await this.staffRepo.findOne({
      where: {
        resetTokenHash: tokenHash,
        resetTokenExpiresAt: MoreThan(new Date()),
      },
    });

    if (!staff) {
      throw new BadRequestException('Invalid or expired password reset token');
    }

    assertPasswordAllowed(newPassword, staff);
    staff.mustChangePassword = false;
    staff.passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);
    staff.passwordChangedAt = new Date(); // signs out every existing session
    staff.failedLoginCount = 0;
    staff.lockedUntil = null;
    staff.resetTokenHash = null;
    staff.resetTokenExpiresAt = null;
    await this.staffRepo.manager.transaction(async (em) => {
      // Use the link up first: of several requests arriving together with the same link, only one finds it still there
      const claimed = await em.getRepository(Staff).update({ id: staff.id, resetTokenHash: tokenHash }, { resetTokenHash: null, resetTokenExpiresAt: null });
      if (!claimed.affected) throw new BadRequestException('Invalid or expired password reset token');
      await em.getRepository(Staff).save(staff);
      await this.auditAccount(staff, 'PASSWORD_RESET_COMPLETED', 'Chose a new password using a reset link; every session was signed out', null, em);
    });
    clearLoginDeviceLocks(staff.id); // a reset ends every device lock on the account (T-075)

    return {
      success: true,
      message: 'Password has been updated successfully. You can now sign in.',
    };
  }
}
