import { randomBytes } from 'node:crypto';

const LETTERS = '0123456789abcdefghjkmnpqrstvwxyz';

/**
 * An ID such as msg_01kd8m... The first ten characters are the time, so IDs
 * sort by age. The other sixteen are random. It never contains a dot, which
 * the signature format uses as a separator.
 */
export function newId(
  prefix: 'snd' | 'key' | 'usr' | 'cus' | 'end' | 'msg' | 'dlv',
  time = Date.now(),
): string {
  let start = '';
  for (let i = 0; i < 10; i += 1) {
    start = LETTERS[time % 32] + start;
    time = Math.floor(time / 32);
  }
  const end = Array.from(randomBytes(16), (byte) => LETTERS[byte % 32]).join('');
  return `${prefix}_${start}${end}`;
}
