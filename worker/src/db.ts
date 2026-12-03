// Postgres access on the Worker: a short-lived `pg` Client per request, with the
// connection string provided by the Hyperdrive binding. Hyperdrive does the
// server-side pooling, so opening/closing a Client per request is cheap and is the
// pattern Cloudflare documents for node-postgres.
import { Client } from "pg";
import { env } from "cloudflare:workers";

// Bindings available to the Worker. Mirror this in wrangler.jsonc.
export interface WorkerEnv {
  HYPERDRIVE: Hyperdrive;
  // Secret (wrangler secret put) used by buscar_producto; absent until configured.
  ANTHROPIC_API_KEY?: string;
  // Optional override; defaults to claude-haiku-5-5 (cheap classifier).
  ANTHROPIC_MODEL?: string;
}

const bindings = env as unknown as WorkerEnv;

/**
 * Run `fn` with a connected Client, always closing it afterwards.
 * Multiple queries in one logical operation should share the one Client.
 */
export async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: bindings.HYPERDRIVE.connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    // Close even on error; never leak a connection back through Hyperdrive.
    await client.end().catch(() => {});
  }
}

/**
 * Run `fn` inside a BEGIN/COMMIT transaction on an already-connected client.
 * Rolls back and rethrows on any error (the caller decides whether to retry).
 */
export async function withTransaction<T>(client: Client, fn: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

/** True for a Postgres unique-violation (SQLSTATE 23505), e.g. a code collision. */
export function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "23505";
}
