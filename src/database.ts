import { PrismaClient, type Prisma } from "@prisma/client";

export interface ReadinessDatabase {
  probe(): Promise<void>;
  disconnect(): Promise<void>;
}

export interface ApiDatabase extends ReadinessDatabase {
  prisma: PrismaClient;
}

export function createReadinessClient(databaseUrl: string): PrismaClient {
  const url = new URL(databaseUrl);
  for (const key of [
    "connection_limit",
    "pool_timeout",
    "connect_timeout",
    "socket_timeout",
  ]) {
    url.searchParams.set(key, "1");
  }
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}

export async function runReadinessQuery<T>(
  client: PrismaClient,
  query: Prisma.PrismaPromise<T>,
): Promise<T> {
  // Apply the timeout on the backend assigned to this transaction by PgBouncer.
  const [, result] = await client.$transaction([
    client.$queryRaw`SELECT set_config('statement_timeout', '500ms', true)`,
    query,
  ]);
  return result;
}

export function createDatabase(databaseUrl: string): ApiDatabase {
  const prisma = new PrismaClient({
    datasources: {
      db: { url: databaseUrl },
    },
  });

  const readiness = createReadinessClient(databaseUrl);
  return {
    prisma,
    async probe() {
      await runReadinessQuery(readiness, readiness.$queryRaw`SELECT 1`);
    },
    async disconnect() {
      const results = await Promise.allSettled([
        prisma.$disconnect(),
        readiness.$disconnect(),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length)
        throw new AggregateError(failures, "Database shutdown failed");
    },
  };
}
