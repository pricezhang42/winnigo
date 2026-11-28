import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { database } from '../lib/server/postgres.mjs';
import {
  collectTicketmaster,
  enrichTicketmaster,
  organizerDescriptions,
} from '../lib/server/ticketmaster-preview.mjs';
import { loadLocalEnv } from './load-env.mjs';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: npm run collect:ticketmaster -- [--match-existing]');
  process.exit(0);
}
if (args.some((arg) => arg !== '--match-existing'))
  throw Error('Unknown Ticketmaster preview option');

loadLocalEnv();
const preview = await collectTicketmaster({ apiKey: process.env.TICKETMASTER_API_KEY });
const pool = args.includes('--match-existing') ? database() : null;
let result;
try {
  result = enrichTicketmaster(preview, pool ? await organizerDescriptions(pool, preview) : []);
} finally {
  await pool?.end();
}

const dir = '.winnigo/collect';
const out = dir + '/ticketmaster-' + result.from + '_to_' + result.through + '.json';
const tmp = out + '.' + randomUUID();
await mkdir(dir, { recursive: true, mode: 0o700 });
try {
  await writeFile(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(tmp, out);
} finally {
  await rm(tmp, { force: true });
}
console.log(JSON.stringify({ events: result.events.length, ...result.coverage }));
console.log('Private preview written to ' + out);
