import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';

export type Problem = 'address_refused' | 'name_not_found';

export class AddressError extends Error {
  constructor(
    readonly problem: Problem,
    message: string,
  ) {
    super(message);
  }
}

export type Resolve = (name: string) => Promise<string[]>;

export const resolveName: Resolve = async (name) =>
  (await lookup(name, { all: true })).map((result) => result.address);

/**
 * Is this address on the public internet? Everything is refused unless it is
 * known to be public, so a new special range is not let in by mistake.
 */
export function isPublicAddress(text: string): boolean {
  if (!ipaddr.isValid(text)) return false;
  const address = ipaddr.parse(text);
  if (address.range() !== 'unicast') return false;
  if (address instanceof ipaddr.IPv6) {
    // Only 2000::/3 is given out for public use today.
    return address.match(ipaddr.IPv6.parse('2000::'), 3);
  }
  // Looks public, but Azure uses it for its own services inside every server.
  return text !== '168.63.129.16';
}

/**
 * Check the parts of a customer's address that need no network. Node.js has
 * already turned forms such as 0x7f.1 or 2130706433 into 127.0.0.1.
 */
export function checkUrl(text: string, localTestReceiver?: string): URL {
  if (!URL.canParse(text)) {
    throw new AddressError('address_refused', 'This is not a valid web address.');
  }
  const url = new URL(text);
  if (url.username || url.password) {
    throw new AddressError(
      'address_refused',
      'The address must not contain a user name or password.',
    );
  }
  if (localTestReceiver && url.origin === localTestReceiver) return url;
  if (url.protocol !== 'https:') {
    throw new AddressError('address_refused', 'The address must start with https://.');
  }
  if (url.port) {
    throw new AddressError('address_refused', 'Only the normal https port is allowed.');
  }
  return url;
}

const withoutBrackets = (host: string) => host.replace(/^\[(.*)\]$/, '$1');

/** Is the host written as numbers, so that no name lookup will happen? */
export function isNumeric(host: string): boolean {
  return ipaddr.isValid(withoutBrackets(host));
}

/**
 * Turn a host into addresses that are safe to connect to. Every result must be
 * public: one private result refuses them all.
 */
export async function publicAddresses(
  host: string,
  resolve: Resolve = resolveName,
  isAllowed: (address: string) => boolean = isPublicAddress,
): Promise<string[]> {
  let addresses = [withoutBrackets(host)];
  if (!isNumeric(host)) {
    try {
      addresses = await resolve(host);
    } catch {
      addresses = [];
    }
    if (addresses.length === 0) {
      throw new AddressError('name_not_found', 'This web address could not be found.');
    }
  }
  if (!addresses.every(isAllowed)) {
    throw new AddressError(
      'address_refused',
      'This address leads to a private network and is not allowed.',
    );
  }
  return addresses;
}
