import { z } from 'zod'

export class AppError extends Error {
  status: number
  code: string
  details?: unknown
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`)
export const forbidden = (message = 'You do not have access to this resource') => new AppError(403, 'FORBIDDEN', message)

export const errorSchema = z
  .object({ error: z.object({ code: z.string(), message: z.string(), details: z.any().optional() }) })
  .describe('Every error uses this shape')

export const errors = { '4xx': errorSchema }
