import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type PaymentAccountStatus = 'CONNECTED' | 'REVOKED' | 'ERROR';
/** What Razorpay last told us about the merchant's own KYC/activation. 'unknown' = nothing reported (an already-activated merchant never triggers an event). */
export type ActivationStatus = 'unknown' | 'created' | 'under_review' | 'needs_clarification' | 'activated' | 'suspended' | 'rejected';

/** A restaurant brand's own Razorpay account, connected to Pangat by OAuth. Tokens are stored encrypted and never leave the server. */
@Entity('restaurant_payment_accounts')
@Index(['razorpayAccountId'], { unique: true, where: "status = 'CONNECTED'" })
export class PaymentAccount {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId: string;

  @Column({ type: 'varchar', length: 20, default: 'razorpay' })
  provider: string;

  @Column({ name: 'razorpay_account_id', type: 'varchar', length: 40 })
  razorpayAccountId: string;

  /** 'test' or 'live': tokens only work in the mode that issued them. */
  @Column({ type: 'varchar', length: 10, default: 'test' })
  mode: string;

  @Column({ type: 'varchar', length: 12, default: 'CONNECTED' })
  status: PaymentAccountStatus;

  @Column({ name: 'activation_status', type: 'varchar', length: 24, default: 'unknown' })
  activationStatus: ActivationStatus;

  @Column({ name: 'access_token_enc', type: 'text', nullable: true })
  accessTokenEnc: string | null;

  @Column({ name: 'refresh_token_enc', type: 'text', nullable: true })
  refreshTokenEnc: string | null;

  /** Razorpay's public key for this merchant (rzp_test_oauth_… / rzp_live_oauth_…): safe for the browser's payment window. */
  @Column({ name: 'public_token', type: 'varchar', length: 120, nullable: true })
  publicToken: string | null;

  @Column({ name: 'access_expires_at', type: 'timestamptz', nullable: true })
  accessExpiresAt: Date | null;

  @Column({ name: 'refresh_expires_at', type: 'timestamptz', nullable: true })
  refreshExpiresAt: Date | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  scopes: string | null;

  @Column({ name: 'connected_by', type: 'varchar', length: 120, nullable: true })
  connectedBy: string | null;

  @Column({ name: 'connected_at', type: 'timestamptz', default: () => 'now()' })
  connectedAt: Date;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  @Column({ name: 'last_refreshed_at', type: 'timestamptz', nullable: true })
  lastRefreshedAt: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
