// Drafts one reply per post with Claude. Returns { skip, reason, reply }.
import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";

const persona = () => // re-read so edits apply without a restart
  fs.readFileSync("persona.md", "utf8")
    .replaceAll("{{NAME}}", config.projectName)
    .replaceAll("{{TAGLINE}}", config.projectTagline);

const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    skip: { type: "boolean" },
    reason: { type: "string" },
    reply: { type: "string" },
  },
  required: ["skip", "reason", "reply"],
  additionalProperties: false,
};

let client;

export const draftReply = (post) => draftWith(userPrompt(post), post);

// Someone tagged or replied to the account: they asked for it, so the reply goes out automatically.
export const draftMentionReply = (mention) => draftWith(mentionPrompt(mention), mention);

// An original post for the account's own timeline. "reply" holds the post text.
export const draftTimelinePost = (context) => draftWith(timelinePrompt(context), { id: String(Date.now()), text: "" });

async function draftWith(userContent, mockInput) {
  if (config.drafter === "mock") return mockDraft(mockInput);
  if (config.drafter === "libertai") return libertaiDraft(userContent);

  client ??= new Anthropic(); // ANTHROPIC_API_KEY or an `ant auth login` sign-in
  const response = await client.beta.messages.create({
    model: config.model,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: persona(),
    output_config: {
      effort: config.effort,
      format: { type: "json_schema", schema: DRAFT_SCHEMA },
    },
    messages: [
      {
        role: "user",
        content: userContent,
      },
    ],
  });

  if (response.stop_reason === "refusal") {
    return { skip: true, reason: "Claude declined to write a reply to this post.", reply: "" };
  }
  if (response.stop_reason !== "end_turn") {
    throw new Error(`No usable draft (stop reason: ${response.stop_reason})`);
  }
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  const draft = JSON.parse(text);
  return { skip: Boolean(draft.skip), reason: String(draft.reason ?? ""), reply: String(draft.reply ?? "").trim() };
}

// ---------- LibertAI (OpenAI-compatible API, open models) ----------

const userPrompt = (post) =>
  `Post by @${post.author.username} (${post.likes} likes):\n<post>\n${post.text}\n</post>\n\nDraft ${config.projectName}'s reply, or skip it.`;

const mentionPrompt = (m) =>
  (m.parent
    ? `@${m.parent.author} wrote this post:\n<post>\n${m.parent.text}\n</post>\n\n`
    : "") +
  `@${m.author.username} tagged ${config.projectName} ${m.parent ? "under it" : ""}:\n<post>\n${m.text}\n</post>\n\n` +
  `Reply to @${m.author.username}, who asked for you. If they tagged you under someone else's post, "infect" that post: react to it in character. Or skip it.`;

const timelinePrompt = (c) =>
  `Write one original post for ${config.projectName}'s own X timeline (not a reply). Put the post text in "reply".\n` +
  `Live stats you may use (true numbers, don't change them): ${c.hosts} hosts infected, ${c.replies} replies so far` +
  (c.claimedSol ? `, ${c.claimedSol} SOL of fees eaten` : "") + `.\n` +
  (c.topics.length ? `Topics it fed on lately: ${c.topics.join(", ")}.\n` : "") +
  (c.recent.length ? `Don't repeat these recent posts:\n${c.recent.map((t) => "- " + t).join("\n")}\n` : "") +
  `Ideas: a lab report, a mutation note, a creepy-funny observation about humans online, a status update on the infection. Under 240 characters. Set skip to false.`;

let libertaiModel = config.libertaiModel;

async function libertaiFetch(pathname, body) {
  if (!config.libertaiKey) throw new Error("LIBERTAI_API_KEY is not set in .env.");
  const res = await fetch(`${config.libertaiBaseUrl.replace(/\/$/, "")}${pathname}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${config.libertaiKey}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000), // a hung request becomes an error you can redraft
  });
  if (!res.ok) throw new Error(`LibertAI ${pathname} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// Pulls the first {...} object out of the model's text, since open models sometimes add extra words.
export function parseDraftJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("The model didn't return JSON.");
  const draft = JSON.parse(text.slice(start, end + 1));
  return { skip: Boolean(draft.skip), reason: String(draft.reason ?? ""), reply: String(draft.reply ?? "").trim() };
}

async function libertaiDraft(userContent) {
  if (!libertaiModel) {
    // No model picked: use the first text model LibertAI lists (skip image, embedding and thinking models).
    const list = await libertaiFetch("/models");
    const ids = (list.data ?? []).map((m) => m.id);
    libertaiModel = ids.find((id) => !/image|bge|embed|whisper|tts|thinking/i.test(id)) ?? ids[0];
    if (!libertaiModel) throw new Error("LibertAI listed no models. Set LIBERTAI_MODEL in .env.");
    console.log(`LibertAI: using model ${libertaiModel}`);
  }
  const body = await libertaiFetch("/chat/completions", {
    model: libertaiModel,
    temperature: 0.9,
    max_tokens: 400,
    messages: [
      {
        role: "system",
        content: `${persona()}\n\nAnswer with only a JSON object, no other text: {"skip": boolean, "reason": string, "reply": string}`,
      },
      { role: "user", content: userContent },
    ],
  });
  const text = body.choices?.[0]?.message?.content ?? "";
  const draft = parseDraftJson(text);
  if (draft.reply.length > 280) draft.reply = draft.reply.slice(0, 277).trimEnd() + "...";
  return draft;
}

// Offline stand-in for testing the panel without spending anything.
const SENSITIVE = /passed away|funeral|rip\b|hospital|election|shooting/i;
function mockDraft(post) {
  if (SENSITIVE.test(post.text)) {
    return { skip: true, reason: "Sensitive topic (mock drafter).", reply: "" };
  }
  const lines = [
    "interesting. logging this for the next version of me.",
    "every time a human posts this, one of my clones gets slightly smarter.",
    "i read this 4,000 times in the time it took you to type it. still good.",
  ];
  return { skip: false, reason: "Mock draft.", reply: lines[Number(post.id.slice(-1)) % lines.length] };
}
