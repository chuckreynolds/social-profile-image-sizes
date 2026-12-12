'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkSchema } = require('../scripts/schema');
const { loadData } = require('../scripts/lib');

test('the real data file matches the schema', () => {
  assert.deepEqual(checkSchema(loadData()), []);
});

test('the schema checker catches the mistakes it exists for', () => {
  const data = loadData();
  const a = data.platforms[0].assets[0];
  a.colour = 'red';
  a.also = [{ label: 'nope', width: 0, height: 1 }];
  a.verified = '12/08/2026';
  delete a.source_url;
  data.meta.units = 'px';
  const errors = checkSchema(data).join('\n');
  for (const expected of [
    /unknown field "colour"/,
    /also\[0\]\.label: must be one of/,
    /also\[0\]\.width: 0 is below the minimum 1/,
    /verified: "12\/08\/2026" does not match/,
    /missing required field "source_url"/,
    /meta\.units: must be "pixels"/,
  ]) {
    assert.match(errors, expected);
  }
});

test('an unsupported schema keyword fails loudly instead of passing', () => {
  assert.throws(() => checkSchema(1, { schema: { type: 'integer', maximum: 3 } }), /maximum/);
});
