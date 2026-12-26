import { createHash } from "node:crypto";
import { STAND_IN } from "../constants.ts";

// Key formats with a fixed, provider-specific shape. A match is almost never a false positive,
// which is what lets the audit report them as "found" rather than "review".
export interface KeyPattern {
  id: string;
  name: string;
  re: RegExp;
}

export const KEY_PATTERNS: KeyPattern[] = [
  { id: "aws-access-key", name: "AWS access key", re: /\b((?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16})\b/g },
  { id: "github-token", name: "GitHub token", re: /\b(gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{82})\b/g },
  { id: "slack-token", name: "Slack token", re: /\b(xox[abposr]-[A-Za-z0-9-]{10,})\b/g },
  { id: "stripe-live-key", name: "Stripe live key", re: /\b((?:sk|rk)_live_[A-Za-z0-9]{20,})\b/g },
  { id: "openai-key", name: "OpenAI key", re: /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})\b/g },
  { id: "anthropic-key", name: "Anthropic key", re: /\b(sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,})\b/g },
  { id: "google-api-key", name: "Google API key", re: /\b(AIza[0-9A-Za-z_-]{35})\b/g },
  { id: "npm-token", name: "npm token", re: /\b(npm_[A-Za-z0-9]{36})\b/g },
  { id: "huggingface-token", name: "Hugging Face token", re: /\b(hf_[A-Za-z]{34})\b/g },
  { id: "sendgrid-key", name: "SendGrid key", re: /\b(SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})\b/g },
  { id: "private-key", name: "Private key", re: /(-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----)/g },
];

/** Cheap pre-filter: a line without any of these can't match a pattern above. */
export const KEY_HINT = /AKIA|ASIA|ABIA|ACCA|gh[pousr]_|github_pat_|xox|_live_|sk-|AIza|npm_|hf_|SG\.|PRIVATE KEY/;

// Docs and tests are full of these; none of them is a real key.
const PLACEHOLDER = /EXAMPLE|example|x{8,}|X{8,}|0{12,}|1234567890|your[_-]?(api[_-]?)?key|placeholder|dummy|redacted/i;

export interface KeyMatch {
  pattern: KeyPattern;
  value: string;
  index: number;
}

export function findKeys(text: string): KeyMatch[] {
  const out: KeyMatch[] = [];
  for (const pattern of KEY_PATTERNS) {
    for (const m of text.matchAll(pattern.re)) {
      const value = m[1]!;
      if (PLACEHOLDER.test(value) || STAND_IN.pattern.test(value)) continue;
      out.push({ pattern, value, index: m.index! });
    }
  }
  return out;
}

/** Enough to recognise a key you own; never enough to use it. */
export function mask(value: string) {
  if (value.startsWith("-----BEGIN")) return value;
  const head = value.match(/^[A-Za-z]+[_-](?:[a-z]+[_-])?/)?.[0] ?? value.slice(0, 4);
  return `${head}…${value.slice(-4)}`;
}

/** Identifies the same key across files and commits without storing it. */
export const keyHash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);

export const SECRETISH_NAME = /(SECRET|PASSWORD|PASSWD|PRIVATE|TOKEN|API_?KEY|ACCESS_?KEY|SERVICE_ROLE|CREDENTIAL)/i;
