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

export async function draftReply(post) {
  if (config.drafter === "mock") return mockDraft(post);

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
        content: `Post by @${post.author.username} (${post.likes} likes):\n<post>\n${post.text}\n</post>\n\nDraft ${config.projectName}'s reply, or skip it.`,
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
