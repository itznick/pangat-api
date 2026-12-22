import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchTable } from '../dist/tables/table-lookup.js';

const tables = ['T01', 'T05', 'O2', 'VIP'].map((tableNumber) => ({ tableNumber }));
const find = (raw) => matchTable(tables, raw)?.tableNumber ?? null;

describe('matchTable: which table did the guest scan or type?', () => {
  it('accepts the usual ways of writing the same table', () => {
    for (const raw of ['T05', 't05', ' 5 ', '05', 'T5', 'Table 5', 'T-05']) assert.equal(find(raw), 'T05', raw);
    assert.equal(find('o02'), 'O2');
    assert.equal(find('vip'), 'VIP');
  });
  it('never sends an order to another section: B5 is not T05', () => {
    assert.equal(find('B5'), null);
    assert.equal(find('O5'), null);
  });
  it('returns nothing for an unknown or empty table', () => {
    for (const raw of ['999', '', '   ', null, undefined, 'patio']) assert.equal(find(raw), null, String(raw));
  });
});
