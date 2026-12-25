import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Logger, HttpException } from '@nestjs/common'
import { QueryFailedError } from 'typeorm'
import { validate } from 'class-validator'
import { plainToInstance } from 'class-transformer'
process.env.JWT_SECRET ||= 'x'.repeat(40)
const { HttpExceptionFilter } = await import('../dist/common/filters/http-exception.filter.js')
const { isUuidShaped } = await import('../dist/common/security/outlet-slug.js')
const { RestaurantsService } = await import('../dist/restaurants/restaurants.service.js')
const { OnboardDto } = await import('../dist/auth/dto/onboard.dto.js')
const { CreateOutletDto } = await import('../dist/organizations/dto/create-outlet.dto.js')
const { ProvisionRestaurantDto } = await import('../dist/admin/dto/provision-restaurant.dto.js')
const { CreateLeadDto } = await import('../dist/leads/dto/create-lead.dto.js')
const { UpdateSettingsDto } = await import('../dist/restaurants/dto/update-settings.dto.js')
const { ErasePhoneDto } = await import('../dist/privacy/privacy.dto.js')
const { canListOutlets, PLATFORM_ROLES } = await import('../dist/platform/permissions.js')

/** Property names that fail validation */
const problems = async (Dto, value) => (await validate(plainToInstance(Dto, value), { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property)

function filterAnswer(error) {
  let status, body
  const res = { status(s) { status = s; return this }, json(b) { body = b } }
  const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ method: 'POST', url: '/x', headers: {} }) }) }
  const original = Logger.prototype.error
  Logger.prototype.error = () => {}
  try { new HttpExceptionFilter().catch(error, host) } finally { Logger.prototype.error = original }
  return { status, body }
}
const pgError = (code, message = 'value "secret-detail" for column x') => new QueryFailedError('INSERT', [], Object.assign(new Error(message), { code }))

describe('database refusals of a caller\'s value are not reported as server failures', () => {
  it('answers 400 for unusable values and 409 for a lost race, without repeating the database text', () => {
    for (const [code, expected] of [['22P02', 400], ['22001', 400], ['22003', 400], ['22007', 400], ['22008', 400], ['23505', 409]]) {
      const { status, body } = filterAnswer(pgError(code))
      assert.equal(status, expected, code)
      assert.equal(body.statusCode, expected)
      assert.ok(!JSON.stringify(body).includes('secret-detail'))
    }
  })
  it('keeps our own faults as 500 (missing column, division by zero, a NOT NULL we forgot, plain errors)', () => {
    for (const code of ['42703', '22012', '23502', '57P01']) assert.equal(filterAnswer(pgError(code)).status, 500, code)
    assert.equal(filterAnswer(Object.assign(new Error('x'), { code: '22P02' })).status, 500) // only real query errors qualify
    assert.equal(filterAnswer(new HttpException('nope', 402)).status, 402)
  })
})

describe('an outlet link can never stand in for another outlet\'s ID', () => {
  const VICTIM = 'f7ab764d-f9fb-4b89-91e5-d947b6c30754'
  it('recognises ID-shaped links', () => {
    assert.ok(isUuidShaped(VICTIM)); assert.ok(isUuidShaped(VICTIM.toUpperCase()))
    for (const s of ['cafe', 'cafe-2', 'f7ab764d', `${VICTIM}-1`]) assert.ok(!isUuidShaped(s), s)
  })
  it('findBySlug resolves like TenantGuard: the slug first, the ID only when no outlet has that slug', async () => {
    const attacker = { id: 'attacker', slug: VICTIM }, victim = { id: VICTIM, slug: 'victim' }
    const find = (rows) => ({ findOne: async ({ where }) => { const w = [].concat(where); return rows.find((r) => w.some((c) => Object.entries(c).every(([k, v]) => r[k] === v))) ?? null } })
    assert.equal((await new RestaurantsService(find([victim, attacker]), {}, {}).findBySlug(VICTIM)).id, 'attacker')
    assert.equal((await new RestaurantsService(find([victim]), {}, {}).findBySlug(VICTIM)).id, VICTIM) // lookup by ID still works
    await assert.rejects(new RestaurantsService(find([]), {}, {}).findBySlug(VICTIM), /not found/)
  })
})

describe('forms refuse text the database cannot hold, naming the field', () => {
  const long = 'x'.repeat(300)
  const onboard = { brandName: 'B', ownerFullName: 'O', mobileNumber: '9876543210', email: 'o@example.com', password: 'Sturdy-Mango-7731', outletName: 'Out', slug: 'out' }
  it('onboarding', async () => {
    assert.deepEqual(await problems(OnboardDto, onboard), [])
    for (const k of ['brandName', 'ownerFullName', 'mobileNumber', 'outletName', 'slug', 'branchArea', 'gstin']) assert.deepEqual(await problems(OnboardDto, { ...onboard, [k]: long }), [k])
  })
  it('GSTIN is checked and normalised everywhere an outlet is created, and stays optional', async () => {
    const outlet = { name: 'Out', slug: 'out' }
    const provision = { brandName: 'B', ownerFullName: 'O', mobileNumber: '9876543210', email: 'o@example.com', outletName: 'Out', slug: 'out' }
    for (const [Dto, base] of [[OnboardDto, onboard], [CreateOutletDto, outlet], [ProvisionRestaurantDto, provision]]) {
      assert.deepEqual(await problems(Dto, { ...base, gstin: 'abc' }), ['gstin'])
      for (const gstin of [undefined, null, '', ' 27aaaaa0000a1z5 ']) assert.deepEqual(await problems(Dto, { ...base, gstin }), [], String(gstin))
      assert.equal(plainToInstance(Dto, { gstin: ' 27aaaaa0000a1z5 ' }).gstin, '27AAAAA0000A1Z5')
    }
  })
  it('demo requests and settings', async () => {
    const lead = { name: 'A', restaurantName: 'R', phone: '9999999999', city: 'Pune', consentAccepted: true }
    for (const k of ['name', 'restaurantName', 'phone', 'city', 'tableCount']) assert.deepEqual(await problems(CreateLeadDto, { ...lead, [k]: long }), [k])
    for (const k of ['name', 'branchArea', 'phone', 'email', 'hsnSac']) assert.deepEqual(await problems(UpdateSettingsDto, { [k]: long }), [k])
    assert.deepEqual(await problems(UpdateSettingsDto, { name: '' }), ['name'])
  })
  it('an erasure is validated like every other request', async () => {
    assert.deepEqual(await problems(ErasePhoneDto, { phone: '9876543210', requestReference: 'PR-ABCDEFGH' }), [])
    assert.deepEqual(await problems(ErasePhoneDto, { phone: 9876543210 }), ['phone'])
    assert.deepEqual(await problems(ErasePhoneDto, { phone: '9876543210', requestReference: { a: 1 } }), ['requestReference'])
  })
})

describe('who on the platform team receives outlet records', () => {
  it('every built-in role that sees restaurants does; a role without that permission does not', () => {
    for (const [role, { permissions }] of Object.entries(PLATFORM_ROLES)) assert.equal(canListOutlets(permissions), permissions.includes('restaurants.view'), role)
    for (const p of [['leads.manage'], [], null, undefined]) assert.equal(canListOutlets(p), false)
  })
})
