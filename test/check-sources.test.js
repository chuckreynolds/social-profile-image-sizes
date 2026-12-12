'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { missingNumbers, collectCitations, samePage } = require('../scripts/check-sources');

const asset = (fields) => ({ id: 'a', label: 'A', render: '', published: true, verified: '2026-12-01', ...fields });

test('missingNumbers flags spec numbers that left the page', () => {
  const assets = [
    { id: 'p/header', asset: asset({ width: 1500, height: 500 }) },
    { id: 'p/banner', asset: asset({ min: { width: 1072, height: 128 } }) },
  ];
  assert.deepEqual(missingNumbers('downscaled to 1500x500. at least 1072 x 128px', assets), []);
  assert.deepEqual(missingNumbers('downscaled to 1600x500. at least 1072 x 128px', assets), [
    { id: 'p/header', numbers: ['1500'] },
  ]);
});

test('missingNumbers ignores also[], which a source need not state', () => {
  const a = asset({ min: { width: 540, height: 960 }, also: [{ label: 'alternate', width: 1080, height: 1920 }] });
  assert.deepEqual(missingNumbers('more than or equal to 540*960px', [{ id: 'x', asset: a }]), []);
});

test('collectCitations only checks numbers for published assets', () => {
  const data = {
    platforms: [{
      id: 'p',
      sources: [{ url: 'https://a.example/' }],
      assets: [
        asset({ id: 'one', source_url: 'https://a.example/' }),
        asset({ id: 'two', published: false, source_url: 'https://a.example/' }),
      ],
    }],
  };
  const c = collectCitations(data).get('https://a.example/');
  assert.deepEqual([...c.cited], ['p', 'p/one', 'p/two']);
  assert.deepEqual(c.assets.map((x) => x.id), ['p/one']);
});

test('samePage ignores trailing slashes and query strings', () => {
  assert.ok(samePage('https://a.example/x', 'https://a.example/x/?language=en_US'));
  assert.ok(!samePage('https://a.example/x', 'https://a.example/y'));
});

test('pageText decodes numeric entities, so quoted apostrophes match (regression)', () => {
  const { pageText } = require('../scripts/lib');
  assert.equal(pageText('<p>doesn&#8217;t exceed 2&#x202F;MB &#39;ok&#39;</p>').trim(), 'doesn’t exceed 2 MB \'ok\'');
});
