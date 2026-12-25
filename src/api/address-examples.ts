import { AddressError, checkUrl, publicAddresses } from '../security/address.js';

const NAMES: Record<string, string[]> = {
  'example.com': ['93.184.215.14'],
  'looks-public.example': ['93.184.215.14', '10.0.0.5'],
};

const EXAMPLES: [string, string][] = [
  ['https://example.com/hooks', 'A normal public address.'],
  ['http://example.com/hooks', 'Not encrypted, so anyone on the way could read it.'],
  ['https://127.0.0.1/admin', 'This computer itself.'],
  ['https://2130706433/admin', 'This computer again, written as one number.'],
  ['https://[::ffff:10.0.0.1]/', 'A private IPv4 address hidden inside IPv6.'],
  ['https://169.254.169.254/latest/meta-data/', 'Where cloud servers keep their keys.'],
  [
    'https://looks-public.example/',
    'A name with two addresses: one public, one private.',
  ],
  ['https://user:secret@example.com/', 'A password inside the address.'],
];

/**
 * Run the real check on a fixed list. The two names have fixed answers here, so
 * this page never makes a network request.
 */
export async function addressExamples() {
  return Promise.all(
    EXAMPLES.map(async ([url, note]) => {
      try {
        const { hostname } = checkUrl(url);
        await publicAddresses(hostname, async (name) => NAMES[name] ?? []);
        return { url, note, allowed: true, reason: 'Allowed.' };
      } catch (error) {
        if (!(error instanceof AddressError)) throw error;
        return { url, note, allowed: false, reason: error.message };
      }
    }),
  );
}
