// What an error may tell the caller. Database and driver errors describe our
// schema and queries, so the caller gets a generic line; the log keeps the rest.
export function publicErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return 'Unexpected error';
  if (/^Prisma|^PrismaClient/.test(error.name) || /prisma|invocation|SELECT|INSERT|relation "/i.test(error.message)) {
    return 'Database error';
  }
  return error.message.slice(0, 300);
}
