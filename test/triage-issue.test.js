'use strict';

// Runs with `npm run test:scripts` (node:test, no dependencies, no network).

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseIssue,
  formSection,
  proposedDimensions,
  findExisting,
  triage,
} = require('../scripts/triage-issue');

const URL = 'https://docs.example.com/profile';
const QUOTE = 'This image will be downscaled to 1500x500.';

// What GitHub renders for .github/ISSUE_TEMPLATE/size-correction.yml.
const FORM_BODY = `### Platform

Mastodon

### Asset

Header

### What the guide says now

_No response_

### What it should say

1500 x 500, max 2MB

### First-party source URL

${URL}

### Quote the relevant line

\`\`\`text
${QUOTE}
\`\`\`

### If there's no first-party source

- [ ] The platform doesn't publish this size — record it as unpublished`;

// .github/ISSUE_TEMPLATE/agent-proposal.md, filled in.
const AGENT_BODY = `## Proposed change

**Platform:** mastodon
**Asset:** header
**Change type:** correction

## Evidence

**URL fetched:** ${URL}
**Date fetched:** 2026-11-20
**How:** plain fetch

**Quoted line from that page:**

\`\`\`
${QUOTE}
\`\`\`

## Proposed JSON

\`\`\`json
{
  "id": "header",
  "label": "Header",
  "render": "downscales to 1500 x 500",
  "width": 1500,
  "height": 500,
  "published": true,
  "source_url": "${URL}",
  "verified": "2026-11-20"
}
\`\`\`
`;

const DATA = {
  platforms: [
    {
      id: 'mastodon',
      name: 'Mastodon',
      assets: [
        { id: 'avatar', label: 'Avatar' },
        { id: 'header', label: 'Header', render: 'downscales to 1500 x 500' },
      ],
    },
  ],
};

function page(text) {
  return async (url) => ({ ok: true, status: 200, final: url, text });
}

const PAGE_WITH_QUOTE = page(`Header Your header is a banner. ${QUOTE} Profile flags`);

test('formSection reads a form answer and treats _No response_ as empty', () => {
  assert.equal(formSection(FORM_BODY, 'Platform'), 'Mastodon');
  assert.equal(formSection(FORM_BODY, 'First-party source URL'), URL);
  assert.equal(formSection(FORM_BODY, 'What the guide says now'), null);
  assert.equal(formSection(FORM_BODY, 'Not a section'), null);
  // The last section runs to the end of the body.
  assert.match(formSection(FORM_BODY, "If there's no first-party source"), /^- \[ \]/);
});

test('parseIssue understands a size-correction form submission', () => {
  const issue = parseIssue(FORM_BODY);
  assert.equal(issue.form, true);
  assert.equal(issue.platform, 'Mastodon');
  assert.equal(issue.asset, 'Header');
  assert.equal(issue.url, URL);
  assert.equal(issue.quote, QUOTE);
  assert.equal(issue.proposedValue, '1500 x 500, max 2MB');
  assert.equal(issue.fetchedOn, null);
  assert.equal(issue.proposed, null);
});

test('parseIssue still reads the agent template', () => {
  const issue = parseIssue(AGENT_BODY);
  assert.equal(issue.form, false);
  assert.equal(issue.platform, 'mastodon');
  assert.equal(issue.url, URL);
  assert.equal(issue.fetchedOn, '2026-11-20');
  assert.equal(issue.quote, QUOTE);
  assert.equal(issue.proposed.width, 1500);
});

test('parseIssue handles CRLF bodies from the browser', () => {
  const crlf = AGENT_BODY.replace(/\n/g, '\r\n');
  assert.deepEqual(parseIssue(crlf), parseIssue(AGENT_BODY));

  const form = parseIssue(FORM_BODY.replace(/\n/g, '\r\n'));
  assert.equal(form.url, URL);
  assert.equal(form.quote, QUOTE);
});

test('proposedDimensions prefers the JSON, falls back to the proposed text', () => {
  assert.deepEqual(proposedDimensions(parseIssue(AGENT_BODY)), ['1500', '500']);
  assert.deepEqual(proposedDimensions(parseIssue(FORM_BODY)), ['1500', '500']);
  assert.deepEqual(proposedDimensions({ proposedValue: '400×400 or 800 x 400' }), ['400', '800']);
  assert.deepEqual(proposedDimensions({ proposedValue: 'max 2MB' }), []);
});

test('findExisting matches a free-text asset name against id or label', () => {
  assert.equal(findExisting(DATA, parseIssue(FORM_BODY)).asset.id, 'header');
  assert.equal(findExisting(DATA, { platform: 'mastodon', asset: 'AVATAR' }).asset.id, 'avatar');
  assert.equal(findExisting(DATA, { platform: 'mastodon', asset: 'banner' }).asset, null);
  assert.equal(findExisting(DATA, { platform: 'myspace', asset: 'header' }).platform, null);
});

test('a complete form submission passes triage', async () => {
  const { report, blocking } = await triage(FORM_BODY, { fetch: PAGE_WITH_QUOTE, data: DATA });
  assert.equal(blocking, 0, report);
  assert.match(report, /Required evidence present \(URL, quote\)/);
  assert.match(report, /Quote found on the cited page/);
  assert.match(report, /Proposed dimensions \(1500 x 500\) appear on the page/);
  assert.match(report, /\*\*Current entry\*\* for `mastodon\/header`/);
  assert.doesNotMatch(report, /date you fetched/);
});

test('a form submission whose quote is not on the page is still blocked', async () => {
  const { report, blocking } = await triage(FORM_BODY, {
    fetch: page('Nothing about headers here.'),
    data: DATA,
  });
  assert.equal(blocking, 1);
  assert.match(report, /Quote not found on the cited page/);
});

test('a form submission with no source URL is blocked', async () => {
  const body = FORM_BODY.replace(URL, '_No response_');
  const { report, blocking } = await triage(body, {
    fetch: () => assert.fail('nothing to fetch'),
    data: DATA,
  });
  assert.equal(blocking, 1);
  assert.match(report, /Missing required evidence:\*\* the first-party source URL\./);
});

test('agent submissions still need a fetch date', async () => {
  const body = AGENT_BODY.replace('**Date fetched:** 2026-11-20', '**Date fetched:** <!-- YYYY-MM-DD -->');
  const { report, blocking } = await triage(body, { fetch: PAGE_WITH_QUOTE, data: DATA });
  assert.equal(blocking, 1);
  assert.match(report, /Missing required evidence:\*\* the date you fetched it\./);
});

test('a complete agent submission passes triage, including from the browser', async () => {
  for (const body of [AGENT_BODY, AGENT_BODY.replace(/\n/g, '\r\n')]) {
    const { report, blocking } = await triage(body, { fetch: PAGE_WITH_QUOTE, data: DATA });
    assert.equal(blocking, 0, report);
    assert.match(report, /Required evidence present \(URL, quote, date\)/);
    // "1500x500" on the page has no word boundary inside it.
    assert.match(report, /Proposed dimensions \(1500 x 500\) appear on the page/);
  }
});
