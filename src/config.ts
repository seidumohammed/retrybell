import { z } from 'zod';

const settings = z
  .object({
    // No default: a server where nobody chose must not run with development rules.
    NODE_ENV: z.enum(['development', 'test', 'production']),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    ENCRYPTION_KEY: z
      .base64()
      .transform((text) => Buffer.from(text, 'base64'))
      .refine((key) => key.length === 32, 'must be 32 bytes in base64'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(8110),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(20),
    ATTEMPT_TIMEOUT_SECONDS: z.coerce.number().positive().max(60).default(15),
    LOAN_SECONDS: z.coerce.number().positive().default(60),
    SWEEP_SECONDS: z.coerce.number().positive().default(10),
    /** Waits between attempts, such as 5,300,1800. Normally left out. */
    RETRY_WAITS_SECONDS: z
      .string()
      .regex(/^\d+(\.\d+)?(,\d+(\.\d+)?)*$/, 'must be numbers with commas between')
      .transform((text) => text.split(',').map((part) => Number(part) * 1000))
      .optional(),
    API_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).default(1_200),
    QUEUE_PREFIX: z.string().default('retrybell'),
    /** Let anyone open a temporary workspace with made-up data. */
    DEMO_ENABLED: z.stringbool().default(false),
    /** Only set this when a proxy always overwrites the header. */
    VISITOR_ADDRESS_HEADER: z
      .string()
      .regex(/^[a-z-]+$/, 'must be a header name in small letters')
      .optional(),
    LOCAL_TEST_RECEIVER: z
      .string()
      .optional()
      .transform((text) => text || undefined)
      .refine(
        (text) => !text || /^http:\/\/127\.0\.0\.1:\d+$/.test(text),
        'must look like http://127.0.0.1:8111',
      ),
  })
  .refine((s) => !(s.NODE_ENV === 'production' && s.LOCAL_TEST_RECEIVER), {
    path: ['LOCAL_TEST_RECEIVER'],
    message: 'must not be set in production',
  })
  // A loan that ends during a normal attempt would send everything twice.
  .refine((s) => s.LOAN_SECONDS >= 2 * s.ATTEMPT_TIMEOUT_SECONDS, {
    path: ['LOAN_SECONDS'],
    message: 'must be at least twice ATTEMPT_TIMEOUT_SECONDS',
  });

export type Config = z.output<typeof settings>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = settings.safeParse(env);
  if (result.success) return result.data;
  // Name the setting and the problem, never its value.
  const problems = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  throw new Error(`Settings are not valid.\n${problems.join('\n')}`);
}
