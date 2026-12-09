import express from "express";
import crypto from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, READ_ONLY_MODE } from "./tools.js";

const SECRET = process.env.SERVER_SECRET;
const PORT = process.env.PORT || 3000;

if (!SECRET || SECRET.length < 24) {
  console.error("SERVER_SECRET manquant ou trop court (minimum 24 caractères).");
  process.exit(1);
}

const safeEqual = (a, b) => {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const app = express();
app.use(express.json({ limit: "4mb" }));

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/mcp/:secret", async (req, res) => {
  if (!safeEqual(req.params.secret, SECRET)) return res.status(404).end();
  try {
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("Erreur MCP:", e.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  }
});

const notAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
app.get("/mcp/:secret", notAllowed);
app.delete("/mcp/:secret", notAllowed);

app.listen(PORT, () =>
  console.error(`github-mcp (HTTP) sur le port ${PORT} — ${READ_ONLY_MODE ? "lecture seule" : "lecture + écriture"}`)
);
