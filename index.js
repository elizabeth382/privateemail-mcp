import express from "express";
import { ImapFlow } from "imapflow";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { rateLimit } from "express-rate-limit";
import { createStore, createVault, createProvider, checkAllowed, escapeHtml } from "./auth-core.js";

// ---- Configuration (set these as environment variables on Render) ----
// Each person signs in with their OWN mailbox when they click "Connect" in
// Claude. No mailbox password is stored in these settings.
const BASE_URL = (process.env.BASE_URL || "").replace(/\/$/, "");   // e.g. https://privateemail-mcp.onrender.com
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY;                   // long random string; encrypts stored mailbox passwords
const ALLOWED_EMAIL_DOMAIN = process.env.ALLOWED_EMAIL_DOMAIN || ""; // e.g. thomasfamilylawcounsel.com
const FIRM_NAME = process.env.FIRM_NAME || "";                      // shown on the sign-in page, e.g. Thomas Law Group, P.C.
const PORT = process.env.PORT || 3000;

// Read-only connector: it only reads mail over IMAP and never sends.
// (Render's free plan blocks outgoing SMTP, so send/reply tools were removed.)
const IMAP_HOST = process.env.IMAP_HOST || "mail.privateemail.com";
const IMAP_PORT = Number(process.env.IMAP_PORT) || 993;

const missing = ["BASE_URL", "ENCRYPTION_KEY"].filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

const store = createStore({
  upstashUrl: process.env.UPSTASH_REDIS_REST_URL,
  upstashToken: process.env.UPSTASH_REDIS_REST_TOKEN,
  prefix: "privateemail",
});
if (store.kind === "memory") {
  console.warn("WARNING: no Upstash settings; sign-ins are kept in memory and lost on every restart.");
}
const vault = createVault(ENCRYPTION_KEY);

// Per-person mailbox credentials, encrypted at rest.
async function saveMailbox(email, pass) {
  await store.set(`mailbox:${email}`, vault.seal({ user: email, pass }));
}
async function loadMailbox(email) {
  const sealed = await store.get(`mailbox:${email}`);
  return sealed ? vault.open(sealed) : null;
}

// ---- Helper: turn imapflow's bare "Command failed" into a useful message ----
// The server's actual reason lives in err.responseText / err.serverResponseCode,
// which the MCP SDK would otherwise drop, leaving Claude with only "Command failed".
function explain(err, stage) {
  if (err.authenticationFailed) {
    return new Error(
      `${stage}: your mailbox rejected the saved password (it may have changed). In Claude, open Settings → Connectors, disconnect PrivateEmail, then connect again with your current password. Server said: ${err.responseText || err.message}`
    );
  }
  const detail = [err.serverResponseCode, err.responseText].filter(Boolean).join(" ");
  return new Error(`${stage} error: ${err.message}${detail ? ` (server said: ${detail})` : ""}`);
}

// ---- Helpers for read_email: readable text + attachment list ----
const MAX_BODY_CHARS = 20000;

// Walk the IMAP body structure: pick the first plain-text and HTML parts,
// and list everything that looks like an attachment.
function walkParts(node, out) {
  if (node.childNodes && node.childNodes.length) {
    for (const child of node.childNodes) walkParts(child, out);
    return out;
  }
