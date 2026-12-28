import { z } from 'zod';

const uuid = z.string().uuid();

// Postgres rejects a malformed uuid with an error (a 500), so check ids from the client first.
export const isUuid = (value: unknown): value is string => uuid.safeParse(value).success;
