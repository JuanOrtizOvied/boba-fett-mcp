// Postgres access on the Worker: a short-lived `pg` Client per request, with the
// connection string provided by the Hyperdrive binding. Hyperdrive does the
// server-side pooling, so opening/closing a Client per request is cheap and is the
// pattern Cloudflare documents for node-postgres.
import { Client } from "pg";
import { env } from "cloudflare:workers";

// Bindings available to the Worker. Mirror this in wrangler.jsonc.
export interface WorkerEnv {
  HYPERDRIVE: Hyperdrive;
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
