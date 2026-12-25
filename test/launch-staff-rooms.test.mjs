/** An owner who switches outlet keeps one live connection: it must follow only the outlet on screen (no database or server needed). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { EventsGateway } = createRequire(import.meta.url)('../dist/events/events.gateway.js')

const outlets = { baner: { id: 'a', organizationId: null }, kothrud: { id: 'b', organizationId: null } }

function setup(delay = {}) {
  const dataSource = {
    getRepository: (entity) => ({
      findOne: async ({ where }) => {
        if (entity.name === 'Staff') return { isActive: true }
        await new Promise((r) => setTimeout(r, delay[where.slug] ?? 0))
        return outlets[where.slug] ?? null
      },
    }),
  }
  const gateway = Object.create(EventsGateway.prototype)
  Object.assign(gateway, { dataSource, logger: { log() {}, warn() {} }, outletRooms: new Map(), kitchenSockets: new Map(), staffSockets: new Map(), connectedClients: new Set() })
  const rooms = new Set(['sock', 'order:1'])
  const client = {
    id: 'sock', rooms, join: (r) => rooms.add(r), leave: (r) => rooms.delete(r),
    data: { user: { id: 'u', role: 'STORE_MANAGER', restaurantId: 'a' } },
  }
  // may open both outlets, without the owner's organisation lookups
  gateway.canJoinOutlet = async (_c, slug) => Boolean(await dataSource.getRepository({ name: 'Restaurant' }).findOne({ where: { slug } }))
  return { gateway, client, rooms }
}

test('switching outlet leaves the previous outlet feed and keeps other rooms', async () => {
  const { gateway, client, rooms } = setup()
  await gateway.handleJoinAdmin(client, 'baner')
  assert.equal((await gateway.handleJoinAdmin(client, 'kothrud')).status, 'joined')
  assert.deepEqual([...rooms].sort(), ['admin:kothrud', 'order:1', 'sock'])
  assert.deepEqual([...gateway.outletRooms.keys()], ['kothrud'])
})

test('the kitchen feed and the console feed are followed separately', async () => {
  const { gateway, client, rooms } = setup()
  await gateway.handleJoinKds(client, 'baner')
  await gateway.handleJoinAdmin(client, 'baner')
  await gateway.handleJoinAdmin(client, 'kothrud')
  assert.ok(rooms.has('kds:baner') && rooms.has('admin:kothrud') && !rooms.has('admin:baner'))
  assert.ok(gateway.outletRooms.get('baner').has('sock'), 'still counted as watching the kitchen feed')
})

test('a slow join for the outlet that was left does not win over the newer one', async () => {
  const { gateway, client, rooms } = setup({ baner: 30 })
  const [old, now] = await Promise.all([gateway.handleJoinAdmin(client, 'baner'), gateway.handleJoinAdmin(client, 'kothrud')])
  assert.equal(old.status, 'superseded')
  assert.equal(now.status, 'joined')
  assert.ok(rooms.has('admin:kothrud') && !rooms.has('admin:baner'))
})

test('a refused join leaves the current feed alone', async () => {
  const { gateway, client, rooms } = setup()
  await gateway.handleJoinAdmin(client, 'baner')
  assert.equal((await gateway.handleJoinAdmin(client, 'nowhere')).status, 'denied')
  assert.ok(rooms.has('admin:baner'))
})
