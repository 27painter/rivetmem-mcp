export function extractTailReminders(redlinesMarkdown: string): string[] {
  const lines = redlinesMarkdown.replace(/\r\n/g, "\n").split("\n");
  const startIdx = lines.findIndex((l) => /^##\s+TAIL_REMINDERS/i.test(l.trim()));
  if (startIdx === -1) return [];

  const reminders: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith("## ")) break;
    const match = /^(?:\d+[.)]|[-*])\s+(.+)$/.exec(trimmed);
    if (match && match[1]) {
      reminders.push(match[1].trim());
      if (reminders.length >= 5) break;
    }
  }
  return reminders;
}
