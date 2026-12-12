#!/usr/bin/env node
'use strict';

/**
 * Checks every source URL in data/sizes.json and reports:
 *
 *   DEAD        404/410, or an error status from a host that answers bots
 *   MOVED       redirected to a different path: the doc probably moved
 *   MISMATCH    the page loads, but numbers a published entry cites from it
 *               are no longer on it: the spec may have changed
 *   UNREACHABLE transport-level failure: TLS chain, DNS, timeout
 *   BLOCKED     a host known to need a browser refused us (needs a human)
 *   STALE       entry hasn't been re-verified in --max-age days
 *   OK          reachable, same URL, and (where we can read it) the numbers
 *               are still on the page
 *
 *   node scripts/check-sources.js [--max-age 90] [--json]
 *
 * Why BLOCKED exists: during the July 2026 audit, curl returned 403 for
 * X, Reddit, SoundCloud, Instagram, Medium and Facebook. Every one of
 * those pages was alive and correct when opened in a real browser. A
 * checker that calls those "broken" trains you to ignore it. MISMATCH is
 * skipped only for hosts that return 200 with the article rendered
 * client-side, where the numbers are never in the HTML.
 */

const {
  loadData,
  BROWSER_UA,
  needsABrowser,
  rendersClientSide,
  pageText,
  specNumbers,
  hasNumber,
} = require('./lib');

const TIMEOUT_MS = 25000;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}

/** Ignore trailing slashes, query strings and locale params when comparing. */
function samePage(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return (
      ua.host === ub.host &&
      ua.pathname.replace(/\/$/, '') === ub.pathname.replace(/\/$/, '')
    );
  } catch {
    return a === b;
  }
}

async function checkUrl(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html,*/*' },
    });

    if (res.status === 404 || res.status === 410) {
      return { status: 'DEAD', code: res.status, final: res.url };
    }
    if (!res.ok) {
      return needsABrowser(url)
        ? { status: 'BLOCKED', code: res.status, final: res.url }
        : { status: 'DEAD', code: res.status, final: res.url };
    }
    if (!samePage(url, res.url)) {
      return { status: 'MOVED', code: res.status, final: res.url };
    }
    return { status: 'OK', code: res.status, final: res.url, text: pageText(await res.text()) };
  } catch (err) {
    // A transport failure never proves the page is gone, and for the hosts
    // we already know need a browser it proves nothing at all.
    const reason = err.cause?.code || err.message;
    return needsABrowser(url)
      ? { status: 'BLOCKED', code: 0, final: url, error: reason }
      : { status: 'UNREACHABLE', code: 0, final: url, error: reason };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * For each published asset citing this page, the spec numbers that no longer
 * appear on it. Only meaningful for pages a plain client can actually read.
 */
function missingNumbers(text, assets) {
  const missing = [];
  for (const { id, asset } of assets) {
    const gone = specNumbers(asset).filter((n) => !hasNumber(text, n));
    if (gone.length > 0) missing.push({ id, numbers: gone });
  }
  return missing;
}

function daysSince(date, now = Date.now()) {
  const then = new Date(`${date}T00:00:00Z`).getTime();
  return Math.floor((now - then) / 86400000);
}

/** Every URL the data cites, with who cites it and which published assets rely on it. */
function collectCitations(data) {
  const citations = new Map();
  const entry = (url) => {
    if (!citations.has(url)) citations.set(url, { cited: new Set(), assets: [] });
    return citations.get(url);
  };
  for (const platform of data.platforms) {
    for (const source of platform.sources || []) entry(source.url).cited.add(platform.id);
    for (const asset of platform.assets) {
      if (!asset.source_url) continue;
      const id = `${platform.id}/${asset.id}`;
      const e = entry(asset.source_url);
      e.cited.add(id);
      if (asset.published) e.assets.push({ id, asset });
    }
  }
  return citations;
}

async function main() {
  const maxAge = Number(arg('--max-age', '90'));
  const asJson = process.argv.includes('--json');
  const data = loadData();

  const results = [];
  for (const [url, { cited, assets }] of collectCitations(data)) {
    const { text, ...result } = await checkUrl(url);
    if (result.status === 'OK' && !rendersClientSide(url)) {
      const missing = missingNumbers(text, assets);
      if (missing.length > 0) {
        result.status = 'MISMATCH';
        result.missing = missing;
      }
    }
    results.push({ url, cited: [...cited], ...result });
  }

  // Staleness is independent of whether the link resolves.
  const stale = [];
  for (const platform of data.platforms) {
    for (const asset of platform.assets) {
      const age = daysSince(asset.verified);
      if (age > maxAge) {
        stale.push({ id: `${platform.id}/${asset.id}`, verified: asset.verified, age });
      }
    }
  }

  const count = (status) => results.filter((r) => r.status === status).length;
  const dead = count('DEAD');

  if (asJson) {
    console.log(JSON.stringify({ results, stale, maxAge }, null, 2));
  } else {
    const order = { DEAD: 0, MOVED: 1, MISMATCH: 2, UNREACHABLE: 3, BLOCKED: 4, OK: 5 };
    results.sort((a, b) => order[a.status] - order[b.status]);
    for (const r of results) {
      const detail = r.status === 'MOVED' ? `\n              -> ${r.final}` : '';
      console.log(`${r.status.padEnd(11)} ${r.code || '-'}  ${r.url}${detail}`);
      if (r.status === 'DEAD' || r.status === 'MOVED') {
        console.log(`              cited by: ${r.cited.join(', ')}`);
      }
      for (const m of r.missing || []) {
        console.log(`              ${m.id}: ${m.numbers.join(', ')} not on the page`);
      }
      if (r.error) {
        console.log(`              ${r.error}`);
      }
    }
    if (stale.length > 0) {
      console.log(`\nSTALE (>${maxAge} days since verification):`);
      for (const s of stale) {
        console.log(`  ${s.id} - ${s.verified} (${s.age} days)`);
      }
    }
    console.log(
      `\n${results.length} sources: ${dead} dead, ${count('MOVED')} moved, ` +
        `${count('MISMATCH')} mismatched, ${count('UNREACHABLE')} unreachable, ` +
        `${count('BLOCKED')} blocked (inconclusive), ${stale.length} stale entries.`
    );
  }

  // Only genuinely-gone docs fail the run. Everything else opens or updates
  // the tracking issue via the workflow but shouldn't break anything.
  if (dead > 0) process.exit(1);
}

if (require.main === module) main();

module.exports = { samePage, missingNumbers, daysSince, collectCitations };
