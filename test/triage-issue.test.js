'use strict';

// node --test (no dependencies, no network: fetch and data are injected)

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseIssue, proposedNumbers, triage } = require('../scripts/triage-issue');

const URL = 'https://docs.example.org/profile';
const QUOTE = 'This image will be downscaled to 1500x500.';
const TODAY = '2026-12-08';

// What GitHub renders for .github/ISSUE_TEMPLATE/size-correction.yml.
const FORM = `### Platform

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

- [ ] The platform doesn't publish this size - record it as unpublished`;

// .github/ISSUE_TEMPLATE/agent-proposal.md, filled in.
const AGENT = `## Proposed change

**Platform:** mastodon
**Asset:** header
**Change type:** correction

## Evidence

**URL fetched:** ${URL}
**Date fetched:** 2026-12-01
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
  "verified": "2026-12-01"
}
\`\`\`
`;

const DATA = {
  platforms: [
    {
      id: 'mastodon',
      name: 'Mastodon',
      sources: [{ title: 'docs', url: 'https://docs.example.org/' }],
      assets: [
        { id: 'avatar', label: 'Avatar', source_url: URL },
        { id: 'header', label: 'Header', render: 'downscales to 1500 x 500', source_url: URL },
      ],
    },
  ],
};

const page = (text) => async (url) => ({ ok: true, status: 200, final: url, text });
const GOOD_PAGE = page(`Header. You can upload a header up to 2MB. ${QUOTE} Profile flags`);
const run = (body, fetch = GOOD_PAGE) => triage(body, { fetch, data: DATA, today: TODAY });
const crlf = (s) => s.replace(/\n/g, '\r\n');

test('issues that are not size proposals get no report', async () => {
  for (const body of ['Cowbell', 'Github avatar size is 500px', '', null, '### Steps\n\nfoo']) {
    const r = await run(body);
    assert.equal(r.status, 'skip');
    assert.equal(r.report, null);
  }
});

test('a complete form submission passes', async () => {
  const r = await run(FORM);
  assert.equal(r.kind, 'form');
  assert.equal(r.blocking, 0, r.report);
  assert.match(r.report, /Quote found on the cited page/);
  assert.match(r.report, /Proposed numbers \(1500, 500\) all appear/);
  assert.match(r.report, /\*\*Current entry\*\* for `mastodon\/header`/);
});

test('a form never needs a fetch date (the form has no such field)', async () => {
  const r = await run(FORM);
  assert.doesNotMatch(r.report, /date you fetched/);
});

test('CRLF bodies parse the same as LF ones (regression)', () => {
  assert.deepEqual(parseIssue(crlf(AGENT)), parseIssue(AGENT));
  assert.deepEqual(parseIssue(crlf(FORM)), parseIssue(FORM));
});

test('"1500x500" on the page counts as 1500 and 500 (regression)', async () => {
  const r = await run(AGENT, page(QUOTE));
  assert.match(r.report, /Proposed numbers \(1500, 500\) all appear/);
});

test('a number embedded in a larger one does not count', async () => {
  const r = await run(AGENT, page(`${QUOTE.replace('1500x500', 'x')} 15000 x 5000`));
  assert.match(r.report, /Not on the page: 1500, 500/);
});

test('every quote block is checked, not just the first (regression)', async () => {
  const fake = AGENT.replace(
    '**Quoted line from that page:**\n\n```\n' + QUOTE + '\n```',
    '**Quoted line from that page:**\n\n```\n' + QUOTE + '\n```\n\n```\nHeaders display at 3000 x 1000.\n```'
  );
  const r = await run(fake);
  assert.equal(r.blocking, 1);
  assert.match(r.report, /1 of 2 quotes not found on the cited page \(quote block 2\)/);
});

test('an unfenced form quote is still checked (regression for the merged PRs)', async () => {
  const unfenced = FORM.replace('```text\n' + QUOTE + '\n```', 'Headers display at 3000 x 1000.');
  const r = await run(unfenced);
  assert.equal(r.blocking, 1, r.report);
  assert.match(r.report, /Quote not found on the cited page/);
});

test('in a form, only the quote section counts as a quote', async () => {
  const noQuote = FORM.replace('```text\n' + QUOTE + '\n```', '_No response_')
    .replace('1500 x 500, max 2MB', '```\n' + QUOTE + '\n```');
  const r = await run(noQuote);
  assert.match(r.report, /Missing required evidence:\*\* a verbatim quote/);
});

test('a real quote containing "e.g." is not mistaken for the placeholder (regression)', () => {
  const body = AGENT.replace(QUOTE, 'Use a common format, e.g. PNG, at 1500x500.');
  assert.deepEqual(parseIssue(body).quotes, ['Use a common format, e.g. PNG, at 1500x500.']);
});

test('the untouched agent placeholder is not a quote', async () => {
  const body = AGENT.replace(
    QUOTE,
    'Paste the sentence that states the number, verbatim. If you cannot quote it,\nyou did not verify it - propose published: false instead.'
  );
  const r = await run(body);
  assert.match(r.report, /Missing required evidence:\*\* a verbatim quote/);
});

test('agent submissions still need a fetch date', async () => {
  const r = await run(AGENT.replace('2026-12-01\n**How', '<!-- YYYY-MM-DD -->\n**How'));
  assert.equal(r.blocking, 1);
  assert.match(r.report, /the date you fetched it/);
});

test('a missing or non-http URL is blocking and nothing is fetched', async () => {
  const noFetch = () => assert.fail('should not fetch');
  for (const url of ['_No response_', 'javascript:alert(1)', 'not a url']) {
    const r = await run(FORM.replace(URL, url), noFetch);
    assert.equal(r.blocking, 1, url);
  }
});

test('a markdown link or <angle> URL is accepted', () => {
  assert.equal(parseIssue(AGENT.replace(URL, `<${URL}>`)).url, URL);
  assert.equal(parseIssue(AGENT.replace(URL, `[docs](${URL})`)).url, URL);
});

test('a whole proposed platform is validated asset by asset (#14 shape)', async () => {
  const platform = {
    id: 'example', name: 'Example', sources: [{ title: 't', url: URL }],
    assets: [
      { id: 'logo', label: 'Logo', render: '1:1', aspect: '1:1', published: true, source_url: URL, verified: '2026-12-01' },
      { id: 'cover', label: 'Cover', render: '4:1', min: { width: 384, height: 96 }, published: true, source_url: URL, verified: '2026-12-01' },
    ],
  };
  const body = AGENT.replace(/```json[\s\S]*```/, '```json\n' + JSON.stringify(platform) + '\n```')
    .replace('**Platform:** mastodon', '**Platform:** example (new)');
  const r = await run(body, page(`${QUOTE} at least 384 x 96 pixels`));
  assert.match(r.report, /Proposed platform \(2 assets\) fails validation/);
  assert.match(r.report, /cover: neither `render` nor `qualifier` mentions declared dimensions 384 x 96/);
  assert.match(r.report, /No platform `example`/);
});

test('schema rules apply to proposals too (unknown field, bad enum)', async () => {
  const body = AGENT.replace('"verified": "2026-12-01"', '"verified": "2026-12-01", "colour": "red"');
  const r = await run(body);
  assert.match(r.report, /unknown field "colour"/);
});

test('a non-integer width from the JSON never reaches a RegExp', async () => {
  const body = AGENT.replace('"width": 1500', '"width": "(a+)+$"');
  assert.deepEqual(proposedNumbers(parseIssue(body)), ['500']);
  const r = await run(body);
  assert.ok(r.report);
});

test('issue text cannot break out of inline code in the bot comment', async () => {
  const body = FORM.replace('Mastodon', 'x` @everyone [click](https://evil.example) `y');
  const r = await run(body);
  // Stays one inline-code span: the backticks the issue tried to close are gone.
  assert.match(r.report, /No platform `x @everyone \[click\] y` in/);
});

test('a bot-blocking host is inconclusive, not a failure', async () => {
  const body = AGENT.replace(URL, 'https://help.x.com/en/some-article');
  const r = await run(body, async (url) => ({ ok: false, status: 403, final: url }));
  assert.equal(r.blocking, 0);
  assert.match(r.report, /needs a human with a browser/i);
});

test('a client-rendered host with no quote in the HTML is inconclusive', async () => {
  const body = AGENT.replace(URL, 'https://help.twitch.tv/s/article/x');
  const r = await run(body, page('Loading'));
  assert.equal(r.blocking, 0);
  assert.match(r.report, /renders its articles in the browser/);
});

test('a quote missing from a normal host is blocking', async () => {
  const r = await run(AGENT, page('Nothing about headers here.'));
  assert.equal(r.blocking, 1);
  assert.match(r.report, /Quote not found on the cited page/);
});

test('absence reports need no quote and are flagged for a human, not blocked', async () => {
  const body = FORM.replace('```text\n' + QUOTE + '\n```', '_No response_')
    .replace("- [ ] The platform doesn't publish", "- [x] The platform doesn't publish");
  const r = await run(body, page('Headers are customizable.'));
  assert.equal(r.blocking, 0, r.report);
  assert.match(r.report, /Reported as an absence/);
});

test('a source on a host the platform has never cited gets a warning', async () => {
  const body = AGENT.replace(URL, 'https://some-size-guide.example.com/mastodon');
  const r = await run(body);
  assert.match(r.report, /`some-size-guide\.example\.com` isn't a host this repo already cites/);
});

test('a fake quote on a host that serves full HTML (LinkedIn) is blocking (regression)', async () => {
  const body = AGENT.replace(URL, 'https://www.linkedin.com/help/linkedin/answer/a1');
  const r = await run(body, page('Upload a 1584 x 396 background photo.'));
  assert.equal(r.blocking, 1, r.report);
  assert.match(r.report, /Quote not found on the cited page/);
});

test("the agent template's own null placeholders don't fail validation (regression)", async () => {
  const body = AGENT.replace('"width": 1500,\n  "height": 500,', '"width": null,\n  "height": null,');
  const r = await run(body);
  assert.equal(r.blocking, 0, r.report);
  assert.match(r.report, /Ignored empty fields: width, height/);
});
