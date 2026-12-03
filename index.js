import express from "express";
import { ImapFlow } from "imapflow";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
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

// Reads and organizes mail over IMAP (move, flag, trash, drafts). It never sends.
// (Render's free plan blocks outgoing SMTP, so drafts are saved for you to send from Outlook.)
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
  const part = node.part || "1"; // single-part messages have no part number
  const type = (node.type || "").toLowerCase();
  const filename = node.dispositionParameters?.filename || node.parameters?.name;
  const isAttachment =
    (node.disposition || "").toLowerCase() === "attachment" || (filename && !type.startsWith("text/"));
  if (isAttachment) {
    out.attachments.push({ index: out.attachments.length, part, filename: filename || "(unnamed)", type, size: node.size || null });
  } else if (type === "text/plain" && !out.plain) {
    out.plain = part;
  } else if (type === "text/html" && !out.html) {
    out.html = part;
  }
  return out;
}

async function downloadText(client, uid, part) {
  const { content } = await client.download(uid, part, { uid: true }); // decoded + converted to UTF-8
  const chunks = [];
  for await (const chunk of content) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf-8");
}

// Download an attachment's raw bytes (base64/quoted-printable already decoded).
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // refuse anything over 25 MB
async function downloadBytes(client, uid, part) {
  const { content } = await client.download(uid, part, { uid: true });
  const chunks = [];
  let total = 0;
  for await (const chunk of content) {
    total += chunk.length;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error("Attachment is larger than 25 MB; download it from Outlook instead.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function htmlToText(html) {
  const text = html
    .replace(/<(script|style|head|title)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, text) => {
      const label = text.replace(/<[^>]+>/g, "").trim();
      return href.startsWith("mailto:") || !label || label === href ? label || href : `${label} (${href})`;
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/\r/g, "");
  return tidy(text);
}

// Trim every line and collapse runs of blank lines (HTML emails are full of
// indentation and empty layout rows).
function tidy(text) {
  return text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---- Helper: run a function with a connected IMAP client, then clean up ----
function newImapClient(creds) {
  return new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: creds.user, pass: creds.pass },
    logger: false,
  });
}

async function withImap(creds, fn) {
  const client = newImapClient(creds);
  try {
    await client.connect();
  } catch (err) {
    console.error("IMAP connect failed:", err.responseText || err.message, err.authenticationFailed ? "(authentication failed)" : "");
    throw explain(err, "IMAP connect");
  }
  try {
    return await fn(client);
  } catch (err) {
    console.error("IMAP command failed:", err.responseText || err.message);
    throw explain(err, "IMAP");
  } finally {
    await client.logout().catch(() => {});
  }
}

// ---- MCP server + tools ----
// A fresh server per request (the SDK's recommended stateless pattern), so one
// request finishing can't close the transport out from under another.
// `creds` is the signed-in person's own mailbox login; every tool uses only it.
function buildServer(creds) {
const server = new McpServer({ name: "privateemail-mcp", version: "1.0.0" });

server.tool(
  "search_emails",
  "Search emails in a PrivateEmail mailbox by sender, subject text, or recency. Returns a list of matching messages with their UID, subject, sender, date — use read_email with the UID to get the full body.",
  {
    query: z.string().optional().describe("Text to search for in subject or sender. Leave blank to just list recent emails."),
    folder: z.string().optional().describe("Mailbox folder, defaults to INBOX"),
    limit: z.number().int().min(1).max(50).optional().describe("Max number of results, default 10"),
  },
  async ({ query, folder, limit }) => {
    const mailbox = folder || "INBOX";
    const max = limit || 10;

    const messages = await withImap(creds, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        let uids;
        if (query && query.trim().length > 0) {
          uids = await client.search(
            { or: [{ subject: query }, { from: query }] },
            { uid: true }
          );
        } else {
          uids = await client.search({ all: true }, { uid: true });
        }
        uids = uids.sort((a, b) => b - a).slice(0, max);

        const results = [];
        for (const uid of uids) {
          const msg = await client.fetchOne(uid, { envelope: true, uid: true }, { uid: true });
          if (!msg) continue;
          results.push({
            uid: msg.uid,
            subject: msg.envelope?.subject || "(no subject)",
            from: msg.envelope?.from?.map((a) => a.address).join(", ") || "(unknown)",
            date: msg.envelope?.date || null,
          });
        }
        return results;
      } finally {
        lock.release();
      }
    });

    return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
  }
);

server.tool(
  "read_email",
  "Fetch a single email by its UID (from search_emails results): sender, recipients, date, subject, the readable body text (HTML emails are converted to plain text), and a list of attachments (name, type, size).",
  {
    uid: z.number().int().describe("The email UID from search_emails"),
    folder: z.string().optional().describe("Mailbox folder, defaults to INBOX"),
  },
  async ({ uid, folder }) => {
    const mailbox = folder || "INBOX";

    const email = await withImap(creds, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const msg = await client.fetchOne(
          uid,
          { envelope: true, bodyStructure: true, uid: true },
          { uid: true }
        );
        if (!msg) return null;

        const parts = walkParts(msg.bodyStructure || {}, { plain: null, html: null, attachments: [] });
        let body = "(no readable text in this email)";
        if (parts.plain) body = tidy(await downloadText(client, uid, parts.plain));
        else if (parts.html) body = htmlToText(await downloadText(client, uid, parts.html));
        if (body.length > MAX_BODY_CHARS) {
          body = body.slice(0, MAX_BODY_CHARS) + `\n\n[…truncated — email is ${body.length} characters long]`;
        }

        const fmt = (list) =>
          (list || []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");
        return {
          uid: msg.uid,
          subject: msg.envelope?.subject || "(no subject)",
          from: fmt(msg.envelope?.from) || "(unknown)",
          to: fmt(msg.envelope?.to),
          cc: fmt(msg.envelope?.cc) || undefined,
          date: msg.envelope?.date || null,
          attachments: parts.attachments,
          body,
        };
      } finally {
        lock.release();
      }
    });

    if (!email) {
      return { content: [{ type: "text", text: `No email found with UID ${uid} in ${mailbox}` }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(email, null, 2) }] };
  }
);

server.tool(
  "download_attachment",
  "Download one attachment from an email, as base64 in chunks. Get the attachment's index from read_email's attachments list. If next_offset is a number, call again with that offset for the next chunk; decode each chunk's base64 separately and join the bytes in order. next_offset null means the file is complete. Read-only: nothing in the mailbox is changed.",
  {
    uid: z.number().int().describe("The email UID from search_emails"),
    index: z.number().int().min(0).describe("The attachment's index from read_email's attachments list"),
    folder: z.string().optional().describe("Mailbox folder, defaults to INBOX"),
    offset: z.number().int().min(0).optional().describe("Byte offset to start this chunk at (default 0); pass the previous chunk's next_offset"),
    max_bytes: z.number().int().min(1024).max(1048576).optional().describe("Chunk size in bytes (default 524288, max 1048576)"),
  },
  async ({ uid, index, folder, offset, max_bytes }) => {
    const mailbox = folder || "INBOX";
    const start = offset || 0;
    const size = max_bytes || 524288;

    const result = await withImap(creds, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const msg = await client.fetchOne(uid, { bodyStructure: true, uid: true }, { uid: true });
        if (!msg) return { error: `No email found with UID ${uid} in ${mailbox}` };
        const { attachments } = walkParts(msg.bodyStructure || {}, { plain: null, html: null, attachments: [] });
        const att = attachments[index];
        if (!att) return { error: `Email ${uid} has no attachment with index ${index} (it has ${attachments.length}).` };

        const bytes = await downloadBytes(client, uid, att.part);
        if (start > bytes.length) return { error: `Offset ${start} is past the end of the file (${bytes.length} bytes).` };
        const end = Math.min(start + size, bytes.length);
        return {
          uid,
          index,
          filename: att.filename,
          type: att.type,
          total_bytes: bytes.length,
          offset: start,
          bytes_returned: end - start,
          next_offset: end < bytes.length ? end : null,
          encoding: "base64",
          data: bytes.subarray(start, end).toString("base64"),
        };
      } finally {
        lock.release();
      }
    });

    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  }
);

// ---- Organizing tools (IMAP only — these work on Render's free plan) ----
// Nothing here sends mail or permanently deletes anything.

// Find a folder by its special-use flag (e.g. \Drafts, \Trash), falling back to a name.
async function findSpecialFolder(client, flag, fallbackName) {
  const folders = await client.list();
  const hit = folders.find((f) => f.specialUse === flag) ||
    folders.find((f) => f.path.toLowerCase() === fallbackName.toLowerCase());
  return hit ? hit.path : fallbackName;
}

const uidList = z.array(z.number().int()).min(1).max(100);
const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });

server.tool(
  "list_folders",
  "List every folder in the mailbox, with its full path (use these paths as `folder` / `to_folder` in other tools).",
  {},
  async () => {
    const folders = await withImap(creds, (client) => client.list());
    return text(folders.map((f) => ({ path: f.path, specialUse: f.specialUse || undefined })));
  }
);

server.tool(
  "create_folder",
  "Create a new mailbox folder. Use '/' or the server's delimiter for subfolders, e.g. 'Archive/2026'.",
  { path: z.string().min(1).describe("Full path of the new folder") },
  async ({ path }) => {
    const res = await withImap(creds, (client) => client.mailboxCreate(path));
    return text({ created: res.path, alreadyExisted: res.created === false });
  }
);

server.tool(
  "move_emails",
  "Move one or more emails (by UID) from one folder to another, e.g. to file them into Archive or Action.",
  {
    uids: uidList.describe("UIDs from search_emails"),
    to_folder: z.string().min(1).describe("Destination folder path (see list_folders)"),
    folder: z.string().optional().describe("Source folder, defaults to INBOX"),
  },
  async ({ uids, to_folder, folder }) => {
    const mailbox = folder || "INBOX";
    const res = await withImap(creds, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        return await client.messageMove(uids, to_folder, { uid: true });
      } finally {
        lock.release();
      }
    });
    return text({ moved: uids.length, from: mailbox, to: res?.destination || to_folder });
  }
);

server.tool(
  "update_flags",
  "Mark emails read/unread and/or flagged/unflagged (the flag shows as a follow-up flag in Outlook).",
  {
    uids: uidList.describe("UIDs from search_emails"),
    folder: z.string().optional().describe("Folder, defaults to INBOX"),
    read: z.boolean().optional().describe("true = mark read, false = mark unread"),
    flagged: z.boolean().optional().describe("true = flag, false = clear flag"),
  },
  async ({ uids, folder, read, flagged }) => {
    if (read === undefined && flagged === undefined) return text("Nothing to change: pass read and/or flagged.");
    const mailbox = folder || "INBOX";
    await withImap(creds, async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const opts = { uid: true };
        if (read === true) await client.messageFlagsAdd(uids, ["\\Seen"], opts);
        if (read === false) await client.messageFlagsRemove(uids, ["\\Seen"], opts);
        if (flagged === true) await client.messageFlagsAdd(uids, ["\\Flagged"], opts);
        if (flagged === false) await client.messageFlagsRemove(uids, ["\\Flagged"], opts);
      } finally {
        lock.release();
      }
    });
    return text({ updated: uids.length, folder: mailbox, read, flagged });
  }
);

server.tool(
  "trash_emails",
  "Move emails to the Trash folder. This does NOT permanently delete them — they can be recovered from Trash in Outlook.",
  {
    uids: uidList.describe("UIDs from search_emails"),
    folder: z.string().optional().describe("Source folder, defaults to INBOX"),
  },
  async ({ uids, folder }) => {
    const mailbox = folder || "INBOX";
    const trash = await withImap(creds, async (client) => {
      const trashPath = await findSpecialFolder(client, "\\Trash", "Trash");
      const lock = await client.getMailboxLock(mailbox);
      try {
        await client.messageMove(uids, trashPath, { uid: true });
      } finally {
        lock.release();
      }
      return trashPath;
    });
    return text({ trashed: uids.length, from: mailbox, to: trash });
  }
);

server.tool(
  "create_draft",
  "Save a draft email to the Drafts folder. It is NOT sent — the user reviews and sends it from Outlook. To draft a reply, pass reply_to_uid so it threads correctly.",
  {
    to: z.string().describe("Recipient address(es), comma-separated"),
    subject: z.string().describe("Subject line"),
    body: z.string().describe("Plain-text body"),
    cc: z.string().optional().describe("CC address(es), comma-separated"),
    reply_to_uid: z.number().int().optional().describe("UID of the email being replied to (optional)"),
    reply_folder: z.string().optional().describe("Folder of the email being replied to, defaults to INBOX"),
  },
  async ({ to, subject, body, cc, reply_to_uid, reply_folder }) => {
    const draftsPath = await withImap(creds, async (client) => {
      const headers = {};
      if (reply_to_uid) {
        const lock = await client.getMailboxLock(reply_folder || "INBOX");
        try {
          const orig = await client.fetchOne(reply_to_uid, { envelope: true }, { uid: true });
          if (orig?.envelope?.messageId) {
            headers.inReplyTo = orig.envelope.messageId;
            headers.references = orig.envelope.messageId;
          }
        } finally {
          lock.release();
        }
      }
      const raw = await new MailComposer({ from: creds.user, to, cc, subject, text: body, ...headers }).compile().build();
      const path = await findSpecialFolder(client, "\\Drafts", "Drafts");
      await client.append(path, raw, ["\\Draft", "\\Seen"]);
      return path;
    });
    return text({ saved_to: draftsPath, to, subject, note: "Draft saved, not sent. Open Drafts in Outlook to review and send." });
  }
);

return server;
}

// ---- HTTP wiring (stateless Streamable HTTP, one transport per request) ----
const app = express();
app.set("trust proxy", 1); // Render sits in front of us; needed for correct client IPs and rate limits

// Serve everything from BASE_URL's address only. Requests that arrive on any
// other address (e.g. the original *.onrender.com one) are sent to BASE_URL,
// so nobody signs in on an address other than the firm's own.
const CANONICAL_HOST = new URL(BASE_URL).hostname;
app.use((req, res, next) => {
  if (req.hostname === CANONICAL_HOST || (req.method === "GET" && req.path === "/")) return next();
  res.redirect(308, BASE_URL + req.originalUrl);
});

app.use(express.json());

// ---- Sign-in: Claude's "Connect" button runs OAuth against this server ----
// The login step is a page where each person enters their OWN mailbox
// address and password. We check the login against the mail server, then
// store it encrypted under that person's address only.
function loginPage({ pending, email = "", error = "" }) {
  const domainNote = ALLOWED_EMAIL_DOMAIN
    ? `Use your <b>@${escapeHtml(ALLOWED_EMAIL_DOMAIN.split(",")[0].trim())}</b> address.`
    : "Use your full email address.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${FIRM_NAME ? escapeHtml(FIRM_NAME) + " · " : ""}Connect Claude to your mailbox</title>
<style>
:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--ink:#1f1e1c;--muted:#6b6862;--line:#d9d6cf;--accent:#1f5f8b;--err:#a3322a}
@media (prefers-color-scheme:dark){:root{--bg:#1b1a19;--card:#262523;--ink:#ecebe8;--muted:#a19e97;--line:#3d3b38;--accent:#6aa9d6;--err:#e58a82}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px}
main{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px;width:100%;max-width:400px}
h1{font-size:20px;margin:0 0 6px}p{margin:0 0 16px;color:var(--muted);font-size:14px}
label{display:block;font-size:14px;font-weight:600;margin:14px 0 6px}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--ink);font:inherit}
button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.err{color:var(--err);font-size:14px;margin:12px 0 0}.fine{font-size:12.5px;margin:16px 0 0}
.firm{font-size:13px;font-weight:600;letter-spacing:.02em;color:var(--accent);margin:0 0 10px}
</style></head><body><main>
${FIRM_NAME ? `<div class="firm">${escapeHtml(FIRM_NAME)}</div>` : ""}
<h1>Connect Claude to your mailbox</h1>
<p>Sign in with <b>your own</b> work mailbox. Claude will be able to search and read only this mailbox. It cannot send, delete or change anything. ${domainNote}</p>
<form method="post" action="/login">
<input type="hidden" name="pending" value="${escapeHtml(pending)}">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${escapeHtml(email)}">
<label for="password">Mailbox password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ""}
<button type="submit">Connect</button>
</form>
<p class="fine">Your password is checked with the mail server, then stored encrypted and used only to read your mail for you. To remove it, disconnect PrivateEmail in Claude's Settings → Connectors.</p>
</main></body></html>`;
}

const provider = createProvider({
  store,
  startLogin: async (res, pendingId) => {
    res.redirect(302, `/login?pending=${encodeURIComponent(pendingId)}`);
  },
});

const MCP_URL = new URL(`${BASE_URL}/mcp`);
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: new URL(BASE_URL),
    resourceServerUrl: MCP_URL,
    resourceName: "Private Email (read-only)",
  })
);

app.get("/login", async (req, res) => {
  const pending = String(req.query.pending || "");
  if (!(await provider.peekPending(pending))) {
    return res.status(400).type("text/plain").send("This sign-in link has expired. Go back to Claude and click Connect again.");
  }
  res.type("html").send(loginPage({ pending }));
});

// Slow down password guessing: 10 attempts per 15 minutes per IP.
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: "draft-7", legacyHeaders: false });

app.post("/login", loginLimiter, express.urlencoded({ extended: false }), async (req, res) => {
  const pending = String(req.body.pending || "");
  const password = String(req.body.password || "");
  if (!(await provider.peekPending(pending))) {
    return res.status(400).type("text/plain").send("This sign-in link has expired. Go back to Claude and click Connect again.");
  }
  const allowed = checkAllowed(req.body.email, ALLOWED_EMAIL_DOMAIN);
  const again = (error) => res.status(400).type("html").send(loginPage({ pending, email: allowed.email, error }));
  if (!allowed.ok) return again(allowed.reason);
  if (!password) return again("Enter your mailbox password.");

  // Prove the login works before saving anything.
  const client = newImapClient({ user: allowed.email, pass: password });
  try {
    await client.connect();
  } catch (err) {
    console.error("Sign-in check failed for", allowed.email, "-", err.responseText || err.message);
    return again(
      err.authenticationFailed
        ? "That email address and password didn't work. Check them by signing in to webmail at privateemail.com."
        : "Couldn't reach the mail server just now. Please try again in a minute."
    );
  } finally {
    await client.logout().catch(() => {});
  }

  await saveMailbox(allowed.email, password);
  console.log("Connected mailbox:", allowed.email);
  await provider.completeLogin(pending, allowed.email, res);
});

// ---- The MCP endpoint: only reachable with a signed-in person's token ----
const requireSignedIn = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL),
});

app.post("/mcp", requireSignedIn, async (req, res) => {
  try {
    const creds = await loadMailbox(req.auth.extra.user);
    if (!creds) {
      return res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "No mailbox saved for this sign-in. Disconnect and reconnect PrivateEmail in Claude." },
        id: null,
      });
    }
    const server = buildServer(creds);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
  }
});

// Stateless server: no standalone SSE stream or sessions to delete. Per the MCP
// spec, answer 405 so clients fall back cleanly instead of treating it as an error.
const methodNotAllowed = (req, res) =>
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

// The old "/mcp/<secret>" address is retired: it let anyone with the link use
// one shared mailbox. Answer clearly instead of a bare 404.
app.all("/mcp/:old", (req, res) =>
  res.status(410).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: `This connector address has been retired. Use ${BASE_URL}/mcp and sign in with your own mailbox.` },
    id: null,
  })
);

app.get("/", (req, res) => res.send("privateemail-mcp is running"));

app.listen(PORT, () => {
  console.log(`privateemail-mcp listening on port ${PORT}`);
});
