import { randomBytes } from 'node:crypto';
import { ESLint } from 'eslint';
import { Webhook } from 'standardwebhooks';
import { describe, expect, it } from 'vitest';
import { readConfig } from '../src/config.js';
import { newId } from '../src/ids.js';
import {
  decryptSecret,
  encryptSecret,
  newSigningSecret,
} from '../src/security/secrets.js';
import { signedHeaders } from '../src/security/signature.js';

describe('signatures', () => {
  const secret = newSigningSecret();
  const body = '{"type":"booking.confirmed","data":{"room":"Höfn ✓"}}';

  it('pass the public Standard Webhooks library', () => {
    const headers = signedHeaders(secret, newId('msg'), body, new Date());
    expect(new Webhook(secret).verify(body, headers)).toEqual(JSON.parse(body));
  });

  it('match the example printed in the library documentation format', () => {
    const now = new Date();
    const headers = signedHeaders(secret, 'msg_1', body, now);
    expect(headers['webhook-signature']).toBe(
      new Webhook(secret).sign('msg_1', now, body),
    );
  });

  it('fail when anything is changed or old', () => {
    const headers = signedHeaders(secret, 'msg_1', body, new Date());
    const check = (text: string, changes = {}, key = secret) =>
      new Webhook(key).verify(text, { ...headers, ...changes });
    expect(() => check(`${body} `)).toThrow();
    expect(() => check(body, { 'webhook-id': 'msg_2' })).toThrow();
    expect(() => check(body, {}, newSigningSecret())).toThrow();
    const old = signedHeaders(secret, 'msg_1', body, new Date(Date.now() - 600_000));
    expect(() => check(body, old)).toThrow();
  });
});

describe('stored secrets', () => {
  const key = randomBytes(32);
  const secret = newSigningSecret();

  it('come back the same, and look different each time', () => {
    const stored = encryptSecret(secret, 'end_1', key);
    expect(stored).not.toContain(secret.slice(6));
    expect(encryptSecret(secret, 'end_1', key)).not.toBe(stored);
    expect(decryptSecret(stored, 'end_1', key)).toBe(secret);
  });

  it('cannot be moved to another endpoint, changed, or read with another key', () => {
    const stored = encryptSecret(secret, 'end_1', key);
    const changed = Buffer.from(stored.slice(3), 'base64');
    changed[40]! ^= 1;
    expect(() => decryptSecret(stored, 'end_2', key)).toThrow();
    expect(() => decryptSecret(stored, 'end_1', randomBytes(32))).toThrow();
    expect(() =>
      decryptSecret(`v1:${changed.toString('base64')}`, 'end_1', key),
    ).toThrow();
  });
});

describe('IDs', () => {
  it('are unique, sort by time and contain no dot', async () => {
    const first = newId('msg');
    await new Promise((done) => setTimeout(done, 3));
    const later = Array.from({ length: 1000 }, () => newId('msg'));
    expect(new Set(later).size).toBe(1000);
    expect(later.every((id) => id > first && /^msg_[0-9a-z]{26}$/.test(id))).toBe(true);
  });
});

describe('settings', () => {
  const good = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://u:p@db/x',
    REDIS_URL: 'redis://r',
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };

  it('accept a complete set', () => expect(readConfig(good).PORT).toBe(8110));

  it('refuse the local test receiver in production', () => {
    const LOCAL_TEST_RECEIVER = 'http://127.0.0.1:8111';
    expect(() => readConfig({ ...good, LOCAL_TEST_RECEIVER })).toThrow(/production/);
    expect(
      readConfig({ ...good, NODE_ENV: 'development', LOCAL_TEST_RECEIVER }),
    ).toMatchObject({ LOCAL_TEST_RECEIVER });
  });

  it('refuse a missing environment name, and never print a value', () => {
    expect(() => readConfig({ ...good, NODE_ENV: undefined })).toThrow(/NODE_ENV/);
    try {
      readConfig({ ...good, ENCRYPTION_KEY: 'c2hvcnQ=' });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toContain('ENCRYPTION_KEY');
      expect(String(error)).not.toContain('c2hvcnQ');
    }
  });
});

describe('the rule that only one file may call customers', () => {
  const lint = async (code: string, filePath: string) => {
    const [result] = await new ESLint().lintText(code, { filePath });
    return result!.messages.map((m) => m.ruleId);
  };

  it('is enforced by the linter', async () => {
    const byImport = "import { request } from 'undici';\nvoid request;\n";
    expect(await lint(byImport, 'src/worker/x.ts')).toContain('no-restricted-imports');
    expect(await lint("void fetch('x');\n", 'src/api/x.ts')).toContain(
      'no-restricted-globals',
    );
    expect(await lint(byImport, 'src/sending/x.ts')).toEqual([]);
  }, 60_000); // Loading the linter is slow on a busy computer.
});
