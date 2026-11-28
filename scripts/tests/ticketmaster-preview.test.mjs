import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectTicketmaster,
  descriptionText,
  enrichTicketmaster,
} from '../../lib/server/ticketmaster-preview.mjs';

const checkedAt = '2026-11-08T17:00:00Z';
const description = 'A jazz quartet performs new arrangements of familiar winter songs.';
const otherDescription = 'A local brass ensemble performs selections from its newest album.';
const ticket = 'https://www.ticketmaster.ca/example/event/ABC123?ref=tracking';
const organizer = 'https://organizer.example/concert';

const event = {
  id: 'a',
  title: 'Winter Concert!',
  venue: 'Old Theatre',
  date: '2026-12-01',
  time: '19:30',
  url: ticket,
  info: 'Please arrive early. Metal detectors and bag searches are in effect.',
  pleaseNote: 'Contact the venue for a refund.',
  status: 'cancelled',
};
const show = {
  ...event,
  title: 'winter concert',
  url: organizer,
  description,
};

test('collects all Winnipeg pages inside the local window with Discovery dates and status', async () => {
  const dates = {
    start: { localDate: '2026-12-01', localTime: '19:30:00' },
    end: { localDate: '2026-12-01', localTime: '21:00:00' },
    status: { code: 'cancelled' },
  };
  const apiEvent = {
    id: 'one',
    name: 'First show',
    dates,
    url: ticket,
    _embedded: {
      venues: [{ name: 'Old Theatre', city: { name: 'Winnipeg' }, country: { countryCode: 'CA' } }],
    },
  };
  const fetches = [];
  const result = await collectTicketmaster({
    apiKey: 'test-key',
    checkedAt,
    fetchPage: async (url, options) => {
      const page = Number(url.searchParams.get('page'));
      fetches.push({ url, options, page });
      return Response.json({
        page: { number: page, totalPages: 2, totalElements: 101 },
        _embedded: {
          events: page
            ? [apiEvent, { ...apiEvent, id: 'two' }]
            : [
                apiEvent,
                { ...apiEvent, id: 'other', _embedded: {} },
                { ...apiEvent, id: 'outside', dates: { start: { localDate: '2027-01-01' } } },
              ],
        },
      });
    },
  });
  assert.deepEqual(
    fetches.map(({ page }) => page),
    [0, 1],
  );
  for (const { url, options } of fetches) {
    assert.equal(url.origin, 'https://app.ticketmaster.com');
    assert.equal(options.redirect, 'error');
    assert.equal(url.searchParams.get('startDateTime'), '2026-11-01T04:00:00Z');
    assert.equal(url.searchParams.get('endDateTime'), '2027-01-01T05:59:59Z');
  }
  assert.deepEqual(
    result.events.map(({ id }) => id),
    ['one', 'two'],
  );
  assert.equal(result.events[0].status, 'cancelled');
  assert.equal(result.events[0].endTime, '21:00');
});

test('Discovery errors omit URLs that may contain credentials', async () => {
  await assert.rejects(
    collectTicketmaster({
      apiKey: 'secret',
      checkedAt,
      fetchPage: async (url) => {
        throw Error(String(url));
      },
    }),
    { message: 'Ticketmaster Discovery request failed' },
  );
});

test('keeps descriptive prose from mixed event text and rejects logistics and clipped teasers', () => {
  assert.equal(
    descriptionText(
      '<p>Friday, December 4, 2026 ' +
        description +
        '</p><p>Notice: NHL will use and share insights with its member clubs for marketing.</p>',
    ),
    description,
  );
  for (const text of [
    'If you purchase a ticket from a source other than this link, we cannot guarantee its authenticity.',
    '**Each Child, Parent or Guardian must have a Photo Experience ticket to attend.',
    'If you are buying multiple tickets, please make sure your whole party is present.',
    'Your tickets will be available for pickup at the ticket window starting at door time.',
    'TWO DOOR TIMES - Please ensure you select the correct ticket.',
    'When the deposit campaign is complete, a member of the team will get in touch.',
    'Join our local artists as they perform a memorable...',
    '<script>Our jazz quartet performs new arrangements of familiar winter songs.</script>',
  ])
    assert.equal(descriptionText(text), null, text);
});

test('prefers API narrative and leaves ticket notes and cancellation intact', () => {
  const result = enrichTicketmaster({ events: [{ ...event, info: description }] }, [
    { ...show, description: otherDescription, ticketUrl: ticket },
  ]);
  assert.equal(result.coverage.discovery, 1);
  assert.equal(result.events[0].description, description);
  assert.deepEqual(result.events[0].descriptionSource, { kind: 'discovery', url: ticket });
  assert.equal(result.events[0].status, 'cancelled');
  assert.equal(result.events[0].pleaseNote, event.pleaseNote);
});

test('matches a ticket event across slug and tracking changes, even when titles differ', () => {
  const result = enrichTicketmaster({ events: [event] }, [
    { ...show, title: 'Holiday concert series', ticketUrl: 'https://ticketmaster.ca/event/abc123' },
  ]);
  assert.equal(result.coverage.organizerTicket, 1);
  assert.deepEqual(result.events[0].descriptionSource, { kind: 'organizerTicket', url: organizer });
  assert.equal(result.events[0].description, description);
});

test('requires a unique exact showtime on both sides and rejects unverified ticket hosts', () => {
  const unrelated = {
    ...show,
    time: '20:30',
    ticketUrl: 'https://ticketmaster.ca.example/event/ABC123',
  };
  assert.equal(
    enrichTicketmaster({ events: [event] }, [unrelated, show]).coverage.organizerShowtime,
    1,
  );
  assert.equal(enrichTicketmaster({ events: [event] }, [unrelated]).coverage.missing, 1);
  assert.equal(enrichTicketmaster({ events: [event] }, [show, { ...show }]).coverage.ambiguous, 1);
  assert.equal(
    enrichTicketmaster({ events: [event, { ...event, id: 'b' }] }, [show]).coverage.ambiguous,
    2,
  );
  assert.equal(
    enrichTicketmaster({ events: [{ ...event, time: null }] }, [show]).coverage.missing,
    1,
  );
});

test('leaves conflicting exact ticket descriptions for review', () => {
  const matches = [
    { ...show, ticketUrl: ticket },
    { ...show, ticketUrl: ticket, description: otherDescription },
  ];
  const result = enrichTicketmaster({ events: [event] }, matches);
  assert.equal(result.coverage.ambiguous, 1);
  assert.equal(result.events[0].description, null);
});
