import { describe, expect, it } from 'vitest';
import { checkUrl, isPublicAddress, publicAddresses } from '../src/security/address.js';

const never = async () => {
  throw new Error('No lookup expected');
};

describe('addresses', () => {
  it.each([
    ['this computer', '127.0.0.1'],
    ['this computer, other form', '127.8.9.1'],
    ['any address', '0.0.0.0'],
    ['private 10', '10.1.2.3'],
    ['private 172', '172.16.0.1'],
    ['private 172, last', '172.31.255.255'],
    ['private 192', '192.168.1.1'],
    ['cloud secrets', '169.254.169.254'],
    ['shared carrier', '100.64.0.1'],
    ['Alibaba secrets', '100.100.100.200'],
    ['Azure services', '168.63.129.16'],
    ['protocol assignments', '192.0.0.1'],
    ['documentation', '192.0.2.1'],
    ['speed tests', '198.18.0.1'],
    ['multicast', '224.0.0.1'],
    ['reserved', '240.0.0.1'],
    ['broadcast', '255.255.255.255'],
    ['IPv6 this computer', '::1'],
    ['IPv6 any', '::'],
    ['IPv6 private', 'fd00::1'],
    ['AWS secrets over IPv6', 'fd00:ec2::254'],
    ['IPv6 link-local', 'fe80::1'],
    ['IPv6 old site-local', 'fec0::1'],
    ['IPv6 multicast', 'ff02::1'],
    ['IPv6 documentation', '2001:db8::1'],
    ['IPv4 inside IPv6', '::ffff:127.0.0.1'],
    ['IPv4 inside IPv6, hex', '::ffff:7f00:1'],
    ['IPv4 inside IPv6, old', '::127.0.0.1'],
    ['IPv4 through NAT64', '64:ff9b::a00:1'],
    ['IPv4 through local NAT64', '64:ff9b:1::a00:1'],
    ['IPv4 through 6to4', '2002:7f00:1::'],
    ['IPv4 through Teredo', '2001:0:7f00:1::'],
    ['not an address', 'localhost'],
  ])('refuses %s: %s', (_name, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    '93.184.215.14',
    '1.1.1.1',
    '172.32.0.1',
    '100.128.0.1',
    '2606:4700:4700::1111',
  ])('allows public %s', (address) => expect(isPublicAddress(address)).toBe(true));
});

describe('web addresses', () => {
  it.each([
    'http://example.com/',
    'ftp://example.com/',
    'file:///etc/passwd',
    'https://example.com:8443/',
    'https://user:pass@example.com/',
    'https://user@example.com/',
    'not an address',
    '',
  ])('refuses %s', (text) => expect(() => checkUrl(text)).toThrow());

  it('allows a normal address, with or without the usual port', () => {
    expect(checkUrl('https://example.com:443/hooks?a=1').href).toBe(
      'https://example.com/hooks?a=1',
    );
  });

  it.each([
    'https://127.0.0.1/',
    'https://127.1/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://0177.0.0.1/',
    'https://127.0.0.1./',
    'https://１２７.0.0.1/',
    'https://[::1]/',
    'https://[::ffff:10.0.0.1]/',
  ])('sees through the disguise in %s', async (text) => {
    await expect(publicAddresses(checkUrl(text).hostname, never)).rejects.toMatchObject(
      {
        problem: 'address_refused',
      },
    );
  });

  it('allows only the exact local test receiver', () => {
    const local = 'http://127.0.0.1:8111';
    expect(checkUrl(`${local}/ok`, local).pathname).toBe('/ok');
    expect(() => checkUrl('http://127.0.0.1:8112/', local)).toThrow();
    expect(() => checkUrl('http://localhost:8111/', local)).toThrow();
    expect(() => checkUrl(`${local}/ok`)).toThrow();
  });
});

describe('names', () => {
  it('refuses a name when any one of its addresses is private', async () => {
    const mixed = async () => ['93.184.215.14', '10.0.0.5'];
    await expect(publicAddresses('mixed.example', mixed)).rejects.toMatchObject({
      problem: 'address_refused',
    });
  });

  it('says when a name does not exist', async () => {
    await expect(publicAddresses('gone.example', never)).rejects.toMatchObject({
      problem: 'name_not_found',
    });
    await expect(
      publicAddresses('empty.example', async () => []),
    ).rejects.toMatchObject({
      problem: 'name_not_found',
    });
  });

  it('refuses localhost through the real lookup', async () => {
    await expect(publicAddresses('localhost')).rejects.toMatchObject({
      problem: 'address_refused',
    });
  });
});
