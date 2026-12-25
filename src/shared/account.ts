/** Hosted version: the owner's data export and account deletion. */
export const ACCOUNT_ROUTES = {
  /** DELETE: disconnects the car and erases everything. */
  root: '/api/account',
  export: '/api/account/export', // GET: .tar.gz
} as const;
