// Strips trailing slash so callers can safely append /path
export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? '').replace(/\/$/, '');
export const SERVER_API_URL = (process.env.API_URL ?? '').replace(/\/$/, '');
