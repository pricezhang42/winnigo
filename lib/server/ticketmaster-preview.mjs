import { load } from 'cheerio';
import { localParts } from '../time-zone.mjs';
import {
  collectionWindow,
  DEFAULT_TIME_ZONE,
  validScheduleDay,
  zonedTimestamp,
} from '../event-schedule.mjs';

const API = 'https://app.ticketmaster.com/discovery/v2/events.json';
const PAGE_SIZE = 100;
const MAX_RESULTS = 1000;
const OFFSET_MARGIN_MS = 3600 * 1000;
const localTime = (value) => (/^\d\d:\d\d:\d\d$/.test(value ?? '') ? value.slice(0, 5) : null);

function apiDate(date) {
  return date.toISOString().replace('.000Z', 'Z');
}

/** Fetch a complete two-month window. Discovery supports deep paging through 1,000 results. */
export async function collectTicketmaster({ apiKey, checkedAt, fetchPage = fetch }) {
  if (!apiKey?.trim()) throw Error('TICKETMASTER_API_KEY is required');
  const { from, to } = collectionWindow(checkedAt);
  const after = new Date(to + 'T12:00:00Z');
  after.setUTCDate(after.getUTCDate() + 1);
  // Discovery may still use a different Winnipeg offset. Filter authoritative local dates below.
  const start = new Date(Date.parse(zonedTimestamp(from, '00:00')) - OFFSET_MARGIN_MS);
  const end = new Date(
    Date.parse(zonedTimestamp(after.toISOString().slice(0, 10), '00:00')) + OFFSET_MARGIN_MS - 1000,
  );
  const events = new Map();
  let pages = 1;

  for (let page = 0; page < pages; page += 1) {
    const url = new URL(API);
    url.search = new URLSearchParams({
      apikey: apiKey.trim(),
      countryCode: 'CA',
      stateCode: 'MB',
      city: 'Winnipeg',
      startDateTime: apiDate(start),
      endDateTime: apiDate(end),
      sort: 'date,asc',
      size: String(PAGE_SIZE),
      page: String(page),
    });
    let data;
    try {
      const response = await fetchPage(url, {
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
      });
      if (!response.ok) throw Error('HTTP ' + response.status);
      data = await response.json();
    } catch (error) {
      // Some request errors include the URL, which contains the API key.
      const status = /^HTTP \d{3}$/.test(error.message) ? ' (' + error.message + ')' : '';
      throw Error('Ticketmaster Discovery request failed' + status);
    }

    const metadata = data?.page;
    const results = data?._embedded?.events;
    if (
      !Number.isInteger(metadata?.totalElements) ||
      !Number.isInteger(metadata.totalPages) ||
      metadata.totalPages < 0 ||
      metadata.totalElements < 0 ||
      metadata.number !== page ||
      (metadata.totalElements > 0 && !Array.isArray(results))
    ) {
      throw Error('Ticketmaster returned an invalid event page');
    }
    if (metadata.totalElements > MAX_RESULTS || metadata.totalPages > MAX_RESULTS / PAGE_SIZE)
      throw Error('Ticketmaster result exceeds the Discovery paging limit');
    if (page === 0) pages = metadata.totalPages;
    if (metadata.totalPages !== pages)
      throw Error('Ticketmaster result changed during paging. Retry.');
    for (const event of results ?? []) {
      const listing = winnipegListing(event, from, to);
      if (listing) events.set(listing.id, listing);
    }
  }

  return { from, through: to, timeZone: DEFAULT_TIME_ZONE, events: [...events.values()] };
}

function winnipegListing(event, from, to) {
  const start = event.dates?.start;
  const venue = event._embedded?.venues?.find(
    (place) =>
      place.city?.name?.toLowerCase() === 'winnipeg' && place.country?.countryCode === 'CA',
  );
  const date = start?.localDate;
  if (
    !event.id ||
    !event.name?.trim() ||
    !validScheduleDay(date) ||
    date < from ||
    date > to ||
    !venue
  )
    return null;

  return {
    id: event.id,
    title: event.name.trim(),
    date,
    time: start.timeTBA || start.noSpecificTime ? null : localTime(start.localTime),
    endDate: event.dates.end?.localDate ?? null,
    endTime: localTime(event.dates.end?.localTime),
    venue: venue.name ?? null,
    address: venue.address?.line1 ?? null,
    category:
      event.classifications?.find((classification) => classification.primary)?.segment?.name ??
      null,
    status: event.dates.status?.code ?? null,
    prices: event.priceRanges ?? [],
    url: event.url ?? null,
    images: (event.images ?? []).filter((image) => image.url),
    description: event.description ?? null,
    info: event.info ?? null,
    additionalInfo: event.additionalInfo ?? null,
    pleaseNote: event.pleaseNote ?? null,
  };
}

const logisticsLead =
  /^(?:tickets?\b|admission\b|doors?\b|ages?\b|all ages\b|legal age\b|reserve\b|book now\b|please\b|note\b|thank you\b|buy\b|important\b|for (?:more|ticket)\b|\d{1,2}(?::\d\d)?\s*(?:am|pm)\b)/i;
const logisticsContent =
  /\b(?:bag (?:policy|searches)|metal detectors|security protocols|proof of age|photo (?:id|i\.d\.)|ticket (?:sales data|limit|purchase|holder|deposit)|tickets? (?:to attend|here|from|includes?|will be available|window)|select the correct ticket|door times?|deposits? (?:are|campaign)|season ticket\(s\)|require a ticket|buy(?:ing)? (?:multiple )?tickets|communal seating|contact information|member clubs|rights reserved|share on|email this page|your purchase|non-refundable|refund(?:ed|s)?\b)|\b(?:doors?|show|admission|tickets?)\s*:\s*(?:\$|\d)|https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
const dateLead =
  /^(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)[, ]+\w+\.? \d{1,2}(?:st|nd|rd|th)?(?:,? \d{4})?\s*(?:[-–|:]\s*)?/i;

const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/** Prefer intact narrative sentences. HTML, ticket logistics and clipped calendar teasers are common. */
export function descriptionText(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const $ = load(value, {}, false);
  $('script, style, nav, header, footer, [hidden]').remove();
  $('br, p, div, li, h1, h2, h3').after('\n');
  const paragraphs = $.root()
    .text()
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim().replace(dateLead, ''))
    .filter((line) => !/(?:\.{3}|…)\s*$/.test(line));
  const sentences = paragraphs.flatMap((line) =>
    [...sentenceSegmenter.segment(line)].map(({ segment }) =>
      segment.trim().replace(/^\*+\s*/, ''),
    ),
  );
  const narrative = sentences.filter(
    (sentence) =>
      sentence.length >= 40 &&
      sentence.length <= 600 &&
      /[.!?]["”’)]?$/.test(sentence) &&
      !logisticsLead.test(sentence) &&
      !logisticsContent.test(sentence),
  );
  return narrative.slice(0, 2).join(' ') || null;
}

export function ticketKey(value) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;
  if (!url || url.protocol !== 'https:') return null;
  const host = url.hostname.replace(/^www\./, '');
  if (host === 'ticketmaster.ca' || host === 'ticketmaster.com') {
    const id = url.pathname.match(/\/event\/([a-z\d]+)\/?$/i)?.[1];
    return id ? 'ticketmaster:' + id.toUpperCase() : null;
  }
  if (host === 'ticketweb.ca' || host === 'ticketweb.com') {
    const id = url.pathname.match(/^\/event\/[^/]+\/(\d+)\/?$/)?.[1];
    return id ? host + ':' + id : null;
  }
  return null;
}

function normalized(value) {
  return (value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function showtimeKey({ title, venue, date, time }) {
  if (!title || !venue || !date || !time) return null;
  return JSON.stringify([normalized(title), normalized(venue), date, time]);
}

function indexBy(records, getKey) {
  const index = new Map();
  for (const record of records) {
    const key = getKey(record);
    if (!key) continue;
    const bucket = index.get(key) ?? [];
    bucket.push(record);
    index.set(key, bucket);
  }
  return index;
}

export function enrichTicketmaster(preview, organizerRecords = []) {
  const byTicket = indexBy(organizerRecords, (record) => ticketKey(record.ticketUrl));
  const byShowtime = indexBy(organizerRecords, showtimeKey);
  const discoveryShowtimes = indexBy(preview.events, showtimeKey);
  const coverage = {
    discovery: 0,
    organizerTicket: 0,
    organizerShowtime: 0,
    ambiguous: 0,
    missing: 0,
  };

  const events = preview.events.map((event) => {
    const { description, info, additionalInfo, ...facts } = event;
    const apiText = [description, info, additionalInfo].map(descriptionText).find(Boolean);
    if (apiText) {
      coverage.discovery += 1;
      return {
        ...facts,
        description: apiText,
        descriptionSource: { kind: 'discovery', url: event.url },
      };
    }

    const exact = byTicket.get(ticketKey(event.url)) ?? [];
    const showtime = showtimeKey(event);
    const sameShow = byShowtime.get(showtime) ?? [];
    const uniqueShowtime = discoveryShowtimes.get(showtime)?.length === 1;
    const candidates = exact.length ? exact : uniqueShowtime ? sameShow : [];
    const descriptions = new Map();
    for (const record of candidates) {
      const text = descriptionText(record.description);
      if (text && record.url) descriptions.set(text, record.url);
    }

    if (descriptions.size === 1 && (exact.length || sameShow.length === 1)) {
      const kind = exact.length ? 'organizerTicket' : 'organizerShowtime';
      const [[text, url]] = descriptions;
      coverage[kind] += 1;
      return { ...facts, description: text, descriptionSource: { kind, url } };
    }
    const kind =
      descriptions.size > 1 ||
      (!exact.length && (sameShow.length > 1 || (sameShow.length && !uniqueShowtime)))
        ? 'ambiguous'
        : 'missing';
    coverage[kind] += 1;
    return { ...facts, description: null, descriptionSource: { kind, url: null } };
  });

  return { ...preview, coverage, events };
}

/** Read public collected descriptions and their sessions from an explicitly selected database. */
export async function organizerDescriptions(pool, { from, through }) {
  const { rows } = await pool.query(
    `SELECT e.title, e.venue, e.description, e.ticket_url AS "ticketUrl",
            e.event_url AS url, s.start_date::text AS date,
            s.start_at
       FROM events e JOIN event_sessions s ON s.event_id = e.id
      WHERE e.source <> 'ticketmaster' AND NOT e.hidden
        AND e.visibility = 'public' AND e.status <> 'gone'
        AND NOT (e.owner_edits ? 'description')
        AND s.start_date BETWEEN $1 AND $2
      ORDER BY e.id, s.start_date, s.id`,
    [from, through],
  );
  return rows.map(({ start_at, ...row }) => ({
    ...row,
    time: start_at ? localParts(start_at).time : null,
  }));
}
