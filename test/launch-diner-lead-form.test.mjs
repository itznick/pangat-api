import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateLeadDto } from '../dist/leads/dto/create-lead.dto.js';

const good = { name: 'Asha', restaurantName: 'Asha Cafe', phone: '+91 98900 12345', city: 'Nagpur', tableCount: '6-12 tables', consentAccepted: true };
const bad = async (patch) => (await validate(plainToInstance(CreateLeadDto, { ...good, ...patch }))).map((e) => e.property);

describe('book-a-demo request', () => {
  it('accepts the ways people write a phone number', async () => {
    for (const phone of ['+91 98900 12345', '9890012345', '098900-12345', '(020) 2512 3456']) assert.deepEqual(await bad({ phone }), [], phone);
  });
  it('refuses a number nobody can call back', async () => {
    for (const phone of ['12345', 'abc', '9'.repeat(16)]) assert.deepEqual(await bad({ phone }), ['phone'], phone);
  });
  it('refuses text longer than the database column with a clear answer, not a server error', async () => {
    assert.deepEqual(await bad({ name: 'x'.repeat(151) }), ['name']);
    assert.deepEqual(await bad({ restaurantName: 'x'.repeat(181) }), ['restaurantName']);
    assert.deepEqual(await bad({ city: 'x'.repeat(101) }), ['city']);
    assert.deepEqual(await bad({ tableCount: 'x'.repeat(51) }), ['tableCount']);
  });
});
