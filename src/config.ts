import { z } from 'zod'

const optional = z.string().optional().transform((v) => v || undefined)

export const config = z
  .object({
    PORT: z.coerce.number().default(3000),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32, 'use at least 32 characters'),
    WEBHOOK_SECRET: z.string().min(1),
    EVAL_HOOKS: z.stringbool().default(false),
    ADMIN_EMAIL: optional,
    ADMIN_PASSWORD: optional,
    GROQ_API_KEYS: z.string().default('').transform((v) => v.split(',').map((k) => k.trim()).filter(Boolean)),
    GROQ_MODEL: z.string().default('openai/gpt-oss-120b'),
    GEMINI_API_KEY: optional,
    GEMINI_MODEL: z.string().default('gemini-helium'),
    // The brief fixes these two. They are settings only so that tests need not wait.
    OFFER_TTL_MS: z.coerce.number().default(30_000),
    RIDER_OFFLINE_MS: z.coerce.number().default(60_000),
    DISPATCH_RADIUS_M: z.coerce.number().default(5_000),
    // A flood cap for each user. Costly routes set their own lower limits.
    RATE_LIMIT_PER_MIN: z.coerce.number().default(12_000),
  })
  .parse(process.env)
