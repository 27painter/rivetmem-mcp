export interface SecretFinding {
  rule: string;
  redactedPreview: string;
}

export class SecretDetectedError extends Error {
  public readonly code = "SECRET_DETECTED";
  public readonly findings: SecretFinding[];

  constructor(findings: SecretFinding[]) {
    const rules = [...new Set(findings.map((f) => f.rule))].join(", ");
    super(
      `Blocked write because sensitive credential pattern was detected (${rules}). Raw values were redacted.`
    );
    this.name = "SecretDetectedError";
    this.findings = findings;
  }
}

export interface SecretScanOptions {
  envSecrets?: string[];
}

const SECRET_PATTERNS: Array<{ rule: string; pattern: RegExp }> = [
  {
    rule: "sk_token",
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    rule: "pem_private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    rule: "jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    rule: "env_secret_assignment",
    pattern:
      /\b(?:RIVETMEM_API_KEY|DASHSCOPE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|API_KEY|SECRET_KEY)\s*=\s*(?!<|\$|""|'')[^\s"']{8,}/gi,
  },
  {
    rule: "json_secret_field",
    pattern:
      /"(?:api[_-]?key|rivetmem_api_key|dashscope_api_key|secret|token|password)"\s*:\s*"(?!<|\$)[^"]{8,}"/gi,
  },
];

function redact(value: string): string {
  if (value.length <= 6) return "[REDACTED]";
  return `${value.slice(0, 3)}...[REDACTED:${value.length}]`;
}

export function scanForSecrets(
  text: string,
  options: SecretScanOptions = {}
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  if (text.length === 0) return findings;

  for (const { rule, pattern } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      findings.push({
        rule,
        redactedPreview: redact(match[0]),
      });
    }
  }

  const envSecrets = options.envSecrets ?? [];
  for (const secret of envSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 8 && text.includes(trimmed)) {
      findings.push({
        rule: "env_value_match",
        redactedPreview: redact(trimmed),
      });
    }
  }

  return findings;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
  } else if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) {
      collectStrings(v, out);
    }
  }
}

export function assertNoSecrets(
  payload: unknown,
  options: SecretScanOptions = {}
): void {
  const strings: string[] = [];
  collectStrings(payload, strings);
  const allFindings: SecretFinding[] = [];
  for (const s of strings) {
    allFindings.push(...scanForSecrets(s, options));
  }
  if (allFindings.length > 0) {
    throw new SecretDetectedError(allFindings);
  }
}
