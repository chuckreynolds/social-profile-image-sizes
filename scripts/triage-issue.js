#!/usr/bin/env node
'use strict';

/**
 * Triages a size-change issue and writes a markdown report.
 *
 *   node scripts/triage-issue.js --body-file issue.md [--out report.md]
 *
 * Understands both ways in: the "Size correction or addition" issue form and
 * the plain-markdown agent template. Anything else is not a size proposal and
 * gets no report (status=skip), so the workflow can run on every issue.
 *
 * Checks, in order of how much they're worth:
 *
 *   1. Is the required evidence there? (URL, a quote, and for agents a date)
 *   2. Is the proposed JSON structurally sound? (same rules as `npm run validate`)
 *   3. **Does every quoted line actually appear on the cited page?**
 *   4. Do the proposed numbers appear on that page at all?
 *
 * (3) is the whole point. Anyone can paste a URL; a quote that survives an
 * automated check against the live page is a much stronger signal that
 * someone, human or agent, actually read the thing.
 *
 * Exit code is always 0. This reports; a human decides.
 */

const fs = require('fs');
const {
  checkAsset,
  loadData,
  BROWSER_UA,
  needsABrowser,
  rendersClientSide,
  pageText,
  specNumbers,
  hasNumber,
  isValidDate,
} = require('./lib');
const { checkSchema } = require('./schema');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}

// --- parsing the issue body -----------------------------------------

/** `**Label:** value` from the agent template, minus template comments. */
function field(body, label) {
  const re = new RegExp(`\\*\\*${label}:?\\*\\*[ \\t]*([^\\n]*)`, 'i');
  const match = body.match(re);
  if (!match) return null;
  const value = match[1].replace(/<!--[\s\S]*?-->/g, '').trim();
  return value === '' ? null : value;
}

/** The answer under a `### Label` heading, as GitHub renders issue forms. */
function formSection(body, label) {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `### ${label}`.toLowerCase());
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^###\s/.test(l));
  const value = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  return value === '' || value === '_No response_' ? null : value;
}

function codeBlocks(text) {
  const blocks = [];
  const re = /```([\w-]*)[^\n]*\n([\s\S]*?)```/g;
  let match;
  while ((match = re.exec(text))) {
    blocks.push({ lang: match[1].toLowerCase(), content: match[2].trim() });
  }
  return blocks;
}

/** The agent template's unfilled quote block, verbatim. Nothing looser. */
function isPlaceholder(text) {
  return /^paste the sentence that states the number, verbatim\./i.test(text.trim());
}

function cleanPlatform(value) {
  if (!value) return null;
  // "postman (new)", "`bluesky`" -> the name alone.
  const name = value.replace(/`/g, '').replace(/\s*\(.*?\)\s*/g, ' ').trim();
  return name === '' ? null : name;
}

function cleanUrl(value) {
  if (!value) return null;
  const token = value.trim().split(/\s+/)[0].replace(/^<|>$/g, '');
  // A markdown link: [text](url)
  const link = token.match(/^\[.*?\]\((.*?)\)$/);
  const url = link ? link[1] : token;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Which template an issue came from: 'form', 'agent', or null for an issue
 * that isn't a size proposal at all.
 */
function issueKind(body) {
  if (formSection(body, 'First-party source URL') !== null ||
      formSection(body, 'Quote the relevant line') !== null ||
      /^### First-party source URL\s*$/m.test(body)) {
    return 'form';
  }
  if (/\*\*URL fetched:?\*\*/i.test(body) || /\*\*Quoted line from that page:?\*\*/i.test(body)) {
    return 'agent';
  }
  return null;
}

function parseIssue(rawBody) {
  // Bodies written in the browser arrive with CRLF line endings.
  const body = (rawBody || '').replace(/\r\n?/g, '\n');
  const kind = issueKind(body);

  let quotes;
  let url;
  let absence;
  if (kind === 'form') {
    // Only the quote section counts, so the URL or proposed value can never
    // stand in for a quote. GitHub fences it (render: text), but a hand-made
    // body may not, and an unfenced quote is still a quote to check.
    const section = formSection(body, 'Quote the relevant line') || '';
    const fenced = codeBlocks(section).map((b) => b.content);
    quotes = fenced.length > 0 ? fenced : section ? [section] : [];
    url = cleanUrl(formSection(body, 'First-party source URL'));
    absence = /- \[x\] The platform doesn't publish this size/i.test(body);
  } else {
    quotes = codeBlocks(body)
      .filter((b) => b.lang !== 'json' && !isPlaceholder(b.content))
      .map((b) => b.content);
    url = cleanUrl(field(body, 'URL fetched'));
    absence = /lost-its-source/i.test(field(body, 'Change type') || '');
  }
  quotes = quotes.map((q) => q.trim()).filter((q) => normalize(q) !== '');

  let proposed = null;
  let jsonError = null;
  const jsonBlock = codeBlocks(body).find((b) => b.lang === 'json');
  if (jsonBlock) {
    try {
      proposed = JSON.parse(jsonBlock.content);
      if (typeOf(proposed) !== 'object') {
        jsonError = 'expected a JSON object (one asset entry, or a whole platform)';
        proposed = null;
      }
    } catch (err) {
      jsonError = err.message;
    }
  }
  const dropped = proposed ? dropNulls(proposed) : [];
  if (proposed && proposed.published === false) absence = true;

  return {
    kind,
    platform: cleanPlatform(field(body, 'Platform') || formSection(body, 'Platform')),
    asset: field(body, 'Asset') || formSection(body, 'Asset'),
    changeType: field(body, 'Change type'),
    url,
    rawUrl: field(body, 'URL fetched') || formSection(body, 'First-party source URL'),
    fetchedOn: kind === 'agent' ? field(body, 'Date fetched') : null,
    quotes,
    proposedValue: field(body, 'Proposed value') || formSection(body, 'What it should say'),
    proposed,
    dropped,
    jsonError,
    absence,
  };
}

/**
 * Removes null-valued fields in place (the agent template ships
 * `"width": null`), from the entry and from each asset of a platform.
 * Returns the names dropped, so the report can say so.
 */
function dropNulls(proposed) {
  const dropped = new Set();
  const targets = [proposed, ...(Array.isArray(proposed.assets) ? proposed.assets : [])];
  for (const target of targets) {
    if (typeOf(target) !== 'object') continue;
    for (const [key, value] of Object.entries(target)) {
      if (value === null) {
        delete target[key];
        dropped.add(key);
      }
    }
  }
  return [...dropped];
}

function typeOf(value) {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/** The asset entries a proposal carries: one asset, or every asset of a platform. */
function proposedAssets(proposed) {
  if (!proposed) return [];
  if (Array.isArray(proposed.assets)) {
    return proposed.assets.filter((a) => typeOf(a) === 'object');
  }
  return [proposed];
}

/**
 * The numbers an issue proposes: positive integers from the JSON entries,
 * otherwise every "W x H" pair in the free-text proposed value.
 */
function proposedNumbers(issue) {
  const fromJson = new Set(proposedAssets(issue.proposed).flatMap(specNumbers));
  if (fromJson.size > 0) return [...fromJson];
  const numbers = new Set();
  for (const [, w, h] of (issue.proposedValue || '').matchAll(/(\d+)\s*[x×*]\s*(\d+)/gi)) {
    numbers.add(String(Number(w)));
    numbers.add(String(Number(h)));
  }
  return [...numbers];
}

/** Loose comparison: case, whitespace and punctuation shouldn't decide this. */
function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/×/g, 'x')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Issue text echoed into the bot comment: one line, no way out of inline code. */
function code(text) {
  const clean = String(text).replace(/[`\r\n]+/g, ' ').trim().slice(0, 120);
  return `\`${clean || ' '}\``;
}

async function fetchPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html,*/*' },
    });
    if (!res.ok) {
      return { ok: false, status: res.status, final: res.url };
    }
    return { ok: true, status: res.status, final: res.url, text: pageText(await res.text()) };
  } catch (err) {
    return { ok: false, status: 0, final: url, error: err.cause?.code || err.message };
  } finally {
    clearTimeout(timer);
  }
}

function findPlatform(data, name) {
  if (!name) return null;
  const wanted = name.toLowerCase();
  return data.platforms.find(
    (p) => p.id === wanted || p.name.toLowerCase() === wanted ||
      (p.aka || []).some((a) => a.toLowerCase() === wanted)
  ) || null;
}

function findAsset(platform, issue) {
  const ids = proposedAssets(issue.proposed).map((a) => a.id).filter(Boolean);
  if (issue.asset) ids.push(issue.asset.toLowerCase());
  return platform.assets.find(
    (a) => ids.includes(a.id) || ids.includes(a.label.toLowerCase())
  ) || null;
}

// --- report ----------------------------------------------------------

const PASS = '✅';
const FAIL = '❌';
const WARN = '⚠️';
const INFO = 'ℹ️';

/**
 * Builds the report for one issue body. `fetch`, `data` and `today` are
 * injectable so every check can be tested without the network.
 */
async function triage(body, { fetch = fetchPage, data, today } = {}) {
  const issue = parseIssue(body);
  if (!issue.kind) return { status: 'skip', kind: null, blocking: 0, report: null };

  const now = today || new Date().toISOString().slice(0, 10);
  const guide = issue.kind === 'form'
    ? 'See [CONTRIBUTING.md](../blob/master/CONTRIBUTING.md#how-to-contribute).'
    : 'See [AGENTS.md](../blob/master/AGENTS.md#proposing-a-change-from-outside-the-repo).';
  const lines = [];
  let blocking = 0;
  let needsHuman = false;

  // --- 1. required evidence ----------------------------------------
  const missing = [];
  if (!issue.url) {
    missing.push(issue.rawUrl ? `a working http(s) URL (got ${code(issue.rawUrl)})` : 'the URL you fetched');
  }
  // An absence report can't quote a sentence that's no longer there.
  if (issue.quotes.length === 0 && !issue.absence) {
    missing.push('a verbatim quote of the line stating the number');
  }
  if (issue.kind === 'agent' && !issue.fetchedOn) missing.push('the date you fetched it');

  if (missing.length > 0) {
    blocking++;
    lines.push(
      `${FAIL} **Missing required evidence:** ${missing.join(', ')}.`,
      '',
      `${guide} A size without a source and a quote can't be reviewed.`
    );
  } else {
    lines.push(`${PASS} Required evidence present.`);
  }
  if (issue.fetchedOn && !isValidDate(issue.fetchedOn)) {
    lines.push(`${WARN} Date fetched ${code(issue.fetchedOn)} isn't a YYYY-MM-DD date.`);
  } else if (issue.fetchedOn && issue.fetchedOn > now) {
    lines.push(`${WARN} Date fetched ${code(issue.fetchedOn)} is in the future.`);
  }

  // --- 2. proposed JSON ---------------------------------------------
  if (issue.jsonError) {
    blocking++;
    lines.push(`${FAIL} **Proposed JSON doesn't parse:** ${issue.jsonError}`);
  } else if (!issue.proposed) {
    lines.push(`${INFO} No proposed JSON. A maintainer will write the entry by hand.`);
  } else {
    const isPlatform = Array.isArray(issue.proposed.assets);
    const errors = checkSchema(issue.proposed, { def: isPlatform ? 'platform' : 'asset' })
      .map((e) => e.replace(/^\$/, isPlatform ? 'platform' : 'entry'));
    const warnings = [];
    for (const asset of proposedAssets(issue.proposed)) {
      const result = checkAsset(asset, { today: now });
      const where = isPlatform ? `${asset.id || '(no id)'}: ` : '';
      errors.push(...result.errors.map((e) => where + e));
      warnings.push(...result.warnings.map((w) => where + w));
    }
    const what = isPlatform
      ? `Proposed platform (${proposedAssets(issue.proposed).length} assets)`
      : 'Proposed entry';
    if (errors.length > 0) {
      blocking++;
      lines.push(
        `${FAIL} **${what} fails validation** (same checks as \`npm run validate\`):`,
        ...[...new Set(errors)].map((e) => `   - ${e}`)
      );
    } else {
      lines.push(`${PASS} ${what} passes validation.`);
    }
    if (warnings.length > 0) {
      lines.push(`${WARN} Warnings:`, ...warnings.map((w) => `   - ${w}`));
    }
    if (issue.dropped.length > 0) {
      lines.push(`${INFO} Ignored empty fields: ${issue.dropped.join(', ')}.`);
    }
  }

  // --- 3. does the source say what the issue claims? ----------------
  if (issue.url) {
    const page = await fetch(issue.url);
    const host = new URL(issue.url).host;
    const clientSide = rendersClientSide(issue.url);

    if (!page.ok && needsABrowser(issue.url)) {
      needsHuman = true;
      lines.push(
        `${INFO} **Couldn't verify the quote automatically.** ${code(host)} refuses ` +
          `automated clients (status ${page.status || 'transport error'}), which says ` +
          'nothing about whether the page is right. Needs a human with a browser.'
      );
    } else if (!page.ok) {
      blocking++;
      lines.push(
        `${FAIL} **Cited page returned ${page.status || 'a transport error'}.**` +
          (page.error ? ` (${code(page.error)})` : '')
      );
    } else {
      if (page.final && page.final !== issue.url) {
        lines.push(`${WARN} Cited URL redirects to ${code(page.final)}. Worth citing the final URL.`);
      }

      const haystack = normalize(page.text);
      const notFound = issue.quotes
        .map((q, i) => (haystack.includes(normalize(q)) ? null : i + 1))
        .filter((n) => n !== null);
      const n = issue.quotes.length;

      if (n === 0) {
        // Only reachable for absence reports.
      } else if (notFound.length === 0) {
        lines.push(
          `${PASS} **${n === 1 ? 'Quote' : `All ${n} quotes`} found on the cited page.** ` +
            'This is the strong signal.'
        );
      } else if (clientSide) {
        needsHuman = true;
        lines.push(
          `${INFO} **Quote not found, but ${code(host)} renders its articles in the browser,** ` +
            'so the text may simply not be in what a script receives. Needs a human with a browser.'
        );
      } else if (issue.absence) {
        needsHuman = true;
        lines.push(
          `${INFO} **Quote not found on the cited page.** This is reported as an absence, so ` +
            'that may be the point. A human needs to confirm what the page says now.'
        );
      } else {
        blocking++;
        const which = n === 1 ? 'Quote' : `${notFound.length} of ${n} quotes`;
        const blocks = n === 1 ? '' : ` (quote block${notFound.length === 1 ? '' : 's'} ${notFound.join(', ')})`;
        lines.push(
          `${FAIL} **${which} not found on the cited page${blocks}.**`,
          '',
          '   The page was fetched but does not contain that text. Either the quote is ' +
            'paraphrased, the content is rendered client-side, or the number came from ' +
            'somewhere other than this page.'
        );
      }

      // Secondary signal: do the numbers appear at all?
      const wanted = proposedNumbers(issue);
      if (wanted.length > 0 && !clientSide) {
        const absent = wanted.filter((num) => !hasNumber(page.text, num));
        if (absent.length === 0) {
          lines.push(`${PASS} Proposed numbers (${wanted.join(', ')}) all appear on the page.`);
        } else {
          lines.push(`${WARN} Not on the page: ${absent.join(', ')} (of ${wanted.join(', ')}).`);
        }
      }
    }
  }

  if (issue.absence) {
    needsHuman = true;
    lines.push(
      `${INFO} Reported as an absence (the platform no longer publishes this). ` +
        'Those are valuable and need a person to confirm.'
    );
  }

  // --- 4. context for the maintainer --------------------------------
  const db = data || loadData();
  const platform = findPlatform(db, issue.platform || (issue.proposed && issue.proposed.id));
  if (issue.platform && !platform) {
    lines.push(`${INFO} No platform ${code(issue.platform)} in \`data/sizes.json\`, so this would be new.`);
  } else if (platform) {
    const knownHosts = new Set(
      [...(platform.sources || []).map((s) => s.url), ...platform.assets.map((a) => a.source_url)]
        .filter(Boolean)
        .map((u) => new URL(u).host)
    );
    if (issue.url && knownHosts.size > 0 && !knownHosts.has(new URL(issue.url).host)) {
      lines.push(
        `${WARN} ${code(new URL(issue.url).host)} isn't a host this repo already cites for ` +
          `${platform.name}. Check it is the platform's own documentation.`
      );
    }
    const existing = findAsset(platform, issue);
    if (existing) {
      lines.push(
        '',
        `**Current entry** for \`${platform.id}/${existing.id}\`:`,
        '```json',
        JSON.stringify(existing, null, 2),
        '```'
      );
    } else if (issue.asset || issue.proposed) {
      lines.push(`${INFO} No matching asset under \`${platform.id}\`, so this would be new.`);
    }
  }

  let verdict;
  if (blocking > 0) {
    verdict = `${FAIL} **${blocking} blocking issue${blocking === 1 ? '' : 's'}.** ` +
      'Please update the issue. This re-runs on every edit.';
  } else if (needsHuman) {
    verdict = `${INFO} **Nothing blocking, but part of this needs a human with a browser.**`;
  } else {
    verdict = `${PASS} **Automated checks passed.** Ready for review.`;
  }

  const report = [
    '<!-- triage-report -->',
    '### Automated triage',
    '',
    verdict,
    '',
    ...lines,
    '',
    '---',
    '<sub>Posted by the `triage-issue` workflow. It checks evidence and structure, ' +
      'not whether the number is correct. A human still confirms that.</sub>',
  ].join('\n');

  return { status: blocking === 0 ? 'pass' : 'needs-info', kind: issue.kind, blocking, report };
}

async function main() {
  const bodyFile = arg('--body-file');
  if (!bodyFile) {
    console.error('usage: triage-issue.js --body-file <path> [--out <path>]');
    process.exit(2);
  }
  const { status, kind, blocking, report } = await triage(fs.readFileSync(bodyFile, 'utf8'));

  if (report) {
    const out = arg('--out');
    if (out) fs.writeFileSync(out, report);
    console.log(report);
  } else {
    console.log('Not a size proposal (neither the issue form nor the agent template). Skipping.');
  }

  // Surface the verdict to the workflow without failing the run.
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `status=${status}\nkind=${kind || ''}\nblocking=${blocking}\n`
    );
  }
}

if (require.main === module) main();

module.exports = {
  parseIssue,
  formSection,
  issueKind,
  proposedNumbers,
  proposedAssets,
  cleanPlatform,
  cleanUrl,
  normalize,
  code,
  triage,
};
