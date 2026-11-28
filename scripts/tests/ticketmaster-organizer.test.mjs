import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addOrganizerSynopses } from '../../lib/server/ticketmaster-organizer.mjs';

const calendar = 'https://www.winnipegfolkfestival.ca/concerts/';
const ticket = (id) => 'https://www.ticketmaster.ca/event/' + id;
const page = (slug) => 'https://www.winnipegfolkfestival.ca/concert/' + slug + '/';
const event = (id, kind = 'missing') => ({
  id,
  url: ticket(id),
  status: 'cancelled',
  description: null,
  descriptionSource: { kind },
});
const card = (id, href) =>
  `<div class="fl-post-grid-post"><a href="${href}">Details</a><a href="${ticket(id)}">Tickets</a></div>`;
const sourceText = 'The Silver Bells quartet plays folk arrangements of winter songs.';
const synopsis = {
  description: 'The Silver Bells quartet performs winter folk songs.',
  quotes: [sourceText],
};
const detail = (id) => `<div class="fl-col"><a href="${ticket(id)}">Buy tickets</a>
  <div class="fl-rich-text"><p>${sourceText}</p><p hidden>Irrelevant private content</p></div></div>`;
const provider = (generate) => ({ model: 'test-model', extractionVersion: '1', generate });
const answer = (value = synopsis) => ({ status: 'completed', text: JSON.stringify(value) });
const preview = (events) => ({
  events,
  coverage: { missing: events.filter((e) => e.descriptionSource.kind === 'missing').length },
});

test('verifies two different ticket links and shares one extraction across runs', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'winnigo-synopsis-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const urls = [];
  const fetchPage = async (url, options) => {
    assert.equal(options.redirect, 'error');
    urls.push(url);
    if (url === calendar)
      return new Response(card('AAA', page('first')) + card('BBB', page('second')));
    if (url === page('first')) return new Response(detail('AAA'));
    assert.equal(url, page('second'));
    return new Response(detail('BBB'));
  };
  const input = preview([event('AAA'), event('BBB'), event('CCC', 'ambiguous')]);
  let called = 0;
  const options = {
    cacheDir,
    fetchPage,
    provider: provider(async ({ text }) => {
      assert.equal(text, sourceText);
      called += 1;
      return answer();
    }),
  };
  const first = await addOrganizerSynopses(input, options);
  const second = await addOrganizerSynopses(input, options);
  assert.deepEqual(urls, [
    calendar,
    page('first'),
    page('second'),
    calendar,
    page('first'),
    page('second'),
  ]);
  assert.deepEqual(first.events, second.events);
  assert.equal(called, 1);
  assert.equal(first.organizerAi.modelRequests, 1);
  assert.equal(second.organizerAi.modelRequests, 0);
  assert.equal(second.organizerAi.reused, 2);
  assert.deepEqual(first.coverage, { missing: 0, organizerAi: 2 });
  assert.equal(first.events[0].status, 'cancelled');
  assert.deepEqual(first.events[1].descriptionSource, {
    kind: 'organizerAi',
    url: page('second'),
    quotes: [sourceText],
  });
  assert.deepEqual(first.events[2], input.events[2]);
});

test('skips external URLs, conflicting cards, details with a wrong ticket and fabricated evidence', async () => {
  const urls = [];
  const fetchPage = async (url) => {
    urls.push(url);
    if (url === calendar)
      return new Response(
        card('AAA', 'https://example.test/concert/external/') +
          card('BBB', page('first')) +
          card('BBB', page('second')) +
          card('CCC', page('wrong-ticket')) +
          card('DDD', page('fake-evidence')),
      );
    return new Response(detail(url === page('wrong-ticket') ? 'EEE' : 'DDD'));
  };
  const input = preview(['AAA', 'BBB', 'CCC', 'DDD'].map((id) => event(id)));
  const result = await addOrganizerSynopses(input, {
    fetchPage,
    provider: provider(async () =>
      answer({ ...synopsis, quotes: ['These words never appeared in the organizer text.'] }),
    ),
  });
  assert.deepEqual(urls, [calendar, page('wrong-ticket'), page('fake-evidence')]);
  assert.deepEqual(result.events, input.events);
  assert.equal(result.organizerAi.conflicts, 1);
  assert.equal(result.organizerAi.failed, 2);
  assert.equal(result.organizerAi.modelRequests, 1);
});
