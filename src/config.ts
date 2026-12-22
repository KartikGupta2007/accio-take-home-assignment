import { z } from 'zod'

const optional = z.string().optional().transform((v) => v || undefined)
const list = (fallback: string) => z.string().default(fallback).transform((v) => v.split(',').map((item) => item.trim()).filter(Boolean))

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
    GROQ_API_KEYS: list(''),
    GROQ_MODELS: list('openai/gpt-oss-120b,openai/gpt-oss-20b'),
    // The brief fixes the first two. These are settings only so that tests need not wait.
    OFFER_TTL_MS: z.coerce.number().default(30_000),
    RIDER_OFFLINE_MS: z.coerce.number().default(60_000),
    // How long an offline rider keeps an order that is not collected yet.
    RIDER_GRACE_MS: z.coerce.number().default(60_000),
    DISPATCH_RADIUS_M: z.coerce.number().default(5_000),
    // A flood cap for each user. Costly routes set their own lower limits.
    RATE_LIMIT_PER_MIN: z.coerce.number().default(12_000),
  })
  .parse(process.env)
