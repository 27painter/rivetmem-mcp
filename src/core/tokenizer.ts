export const TOKENIZER_VERSION = "cjk-bigram-v1";

const CODE_TOKEN_RE =
  /[A-Za-z0-9][A-Za-z0-9_.\-/:]*[A-Za-z0-9]|[A-Za-z0-9]+/g;
const CJK_SEQ_RE = /[\u4e00-\u9fa5]+/g;

function splitCamelAndSeparators(token: string): string[] {
  const parts = token
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[_.\-/:\s]+/)
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  return parts;
}

export function extractSearchTokens(text: string): {
  tokens: string[];
  singleCjkChars: string[];
} {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const singleCjkChars: string[] = [];
  const seenSingleCjk = new Set<string>();

  const push = (t: string): void => {
    const lower = t.toLowerCase();
    if (lower.length === 0 || seen.has(lower)) return;
    seen.add(lower);
    tokens.push(lower);
  };

  // 1. Preserve exact code identifiers & paths, plus split sub-tokens.
  CODE_TOKEN_RE.lastIndex = 0;
  let codeMatch: RegExpExecArray | null;
  while ((codeMatch = CODE_TOKEN_RE.exec(text)) !== null) {
    const raw = codeMatch[0];
    push(raw);
    const subParts = splitCamelAndSeparators(raw);
    if (subParts.length > 1) {
      for (const part of subParts) {
        push(part);
      }
    }
  }

  // 2. Emit CJK bigrams (length >= 2) and track standalone 1-char CJK tokens.
  CJK_SEQ_RE.lastIndex = 0;
  let cjkMatch: RegExpExecArray | null;
  while ((cjkMatch = CJK_SEQ_RE.exec(text)) !== null) {
    const seq = cjkMatch[0];
    if (seq.length === 1) {
      if (!seenSingleCjk.has(seq)) {
        seenSingleCjk.add(seq);
        singleCjkChars.push(seq);
      }
      push(seq);
    } else {
      for (let i = 0; i < seq.length - 1; i++) {
        push(seq.slice(i, i + 2));
      }
    }
  }

  return { tokens, singleCjkChars };
}

export function tokenizeForSearch(text: string): string {
  return extractSearchTokens(text).tokens.join(" ");
}

function escapeFtsPhrase(token: string): string {
  const escaped = token.replace(/"/g, '""');
  return `"${escaped}"`;
}

export interface BuiltFtsQuery {
  andExpr: string | null;
  orExpr: string | null;
  tokens: string[];
  singleCjkChars: string[];
}

export function buildFtsMatchQuery(rawQuery: string): BuiltFtsQuery {
  const { tokens, singleCjkChars } = extractSearchTokens(rawQuery);
  if (tokens.length === 0) {
    return {
      andExpr: null,
      orExpr: null,
      tokens: [],
      singleCjkChars: [],
    };
  }

  // Build AND expression from primary query terms:
  // If rawQuery contains a multi-segment identifier (e.g., src/core/fts.ts),
  // exact phrase matching on both raw + sub-tokens still works because both are indexed.
  const quoted = tokens.map(escapeFtsPhrase);
  const andExpr = quoted.join(" AND ");
  const orExpr = quoted.length > 1 ? quoted.join(" OR ") : andExpr;

  return {
    andExpr,
    orExpr,
    tokens,
    singleCjkChars,
  };
}
