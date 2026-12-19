const STATE_WORDS =
  /\b(failed|failing|failure|recovered|recovery|resolved|firing|triggered|degraded|restored|down|up|ok|alert|check)\b/g;

export function alertTopic(text: string): string {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\d+/g, " ")
    .replace(STATE_WORDS, " ")
    .replace(/[^\p{L}]+/gu, " ")
    .trim()
    .slice(0, 80);
}

export function alertExcerpt(text: string, limit = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}
