// S0 spike: a stateless MCP server on a Cloudflare Worker that renders one MCP App
// card. Proves the stack (createMcpHandler + ext-apps v2) BEFORE porting the real
// tools and the Postgres layer. No database here by design.
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

import { findProducts } from "./repository";

// cards.html is imported as a Text module (see wrangler.jsonc "rules"); on a Worker
// there is no filesystem to read it from at runtime.
import cardHtml from "./card.html";

const RESOURCE_URI = "ui://boba-fett/spike-card.html";

function createServer(): McpServer {
  const server = new McpServer({
    name: "Boba Fett Worker (spike)",
    version: "0.0.0",
  });

  // Tool -> UI link via _meta.ui.resourceUri. Calling it returns a card.
  registerAppTool(
    server,
    "spike_card",
    {
      title: "Spike card",
      description:
        "S0 smoke test: returns an MCP App card rendered from the Cloudflare Worker.",
      inputSchema: z.object({
        mensaje: z
          .string()
          .optional()
          .describe("Optional text echoed back inside the card."),
      }),
      _meta: { ui: { resourceUri: RESOURCE_URI } },
    },
    async ({ mensaje }) => {
      const payload = {
        message: mensaje ?? "Hola desde el Worker",
        timestamp: new Date().toISOString(),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  );

  // S1 smoke tool: proves the Worker can reach Postgres through Hyperdrive and run
  // the ported fuzzy search. Text-only (no card yet — that is S2).
  server.registerTool(
    "buscar_catalogo",
    {
      description:
        "S1 smoke test: fuzzy-search the product catalog via Hyperdrive/Postgres.",
      inputSchema: {
        query: z.string().describe("Product name or fragment to search for."),
      },
    },
    async ({ query }) => {
      const results = await findProducts({ query, limit: 5 });
      const lines = results.map((p) => `- ${p.code} · ${p.name}`).join("\n");
      return {
        content: [
          {
            type: "text",
            text: `Encontrados ${results.length}:\n${lines || "(sin resultados)"}`,
          },
        ],
      };
    },
  );

  // UI resource: serves the card HTML. Empty CSP = no external resources (secure
  // default); the spike card is fully self-contained.
  registerAppResource(
    server,
    "Spike card UI",
    RESOURCE_URI,
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: cardHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Response | Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
