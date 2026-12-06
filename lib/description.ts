// Remove internal review labels without dropping the visible flaws that follow.
// Applied to generated prose only, before the seller edits it.
export function cleanGeneratedDescription(description: string): string {
  return description
    .replace(
      /\bpreliminary\s+(?:used\s+)?cosmetic\s+(?:condition|grade|assessment)\s*(?:with\s+)?/gi,
      "",
    )
    .replace(
      /\bbuyer\s+to\s+verify\s+measurements\s*\.?/gi,
      "See photos for measurements.",
    )
    .replace(/\bseller\s+to\s+verify\s*\.?/gi, "")
    .replace(/(^|[.!?])\s*[;:,]+\s*/g, "$1 ")
    .replace(/\s+([.;,])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .replace(
      /(^|[.!?]\s+)([a-z])/g,
      (_, start, letter) => start + letter.toUpperCase(),
    );
}

// Web search makes the model cite sources inline as markdown links, e.g.
// "([maker.com](https://maker.com/page?utm_source=openai))". Listings carry
// no links: drop parenthesized citations, keep a bare link's text, drop URLs.
export function stripCitations(text: string): string {
  return text
    .replace(/\s*\(\s*\[[^\]]*\]\([^)\s]*\)?\s*\)?/g, "")
    .replace(/\[([^\]]*)\]\([^)\s]*\)?/g, "$1")
    .replace(/\s*\bhttps?:\/\/\S+/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,;])/g, "$1")
    .trim();
}

// Applies stripCitations to every string in the model's raw JSON.
export function stripCitationsDeep<T>(value: T): T {
  if (typeof value === "string") return stripCitations(value) as T;
  if (Array.isArray(value)) return value.map(stripCitationsDeep) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, stripCitationsDeep(v)]),
    ) as T;
  return value;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// eBay renders listingDescription as HTML, so plain-text line breaks and "- "
// bullets would collapse into one run-on block and a literal "<" or "&" would
// be read as markup. Blank lines split paragraphs, single newlines become
// <br>, and runs of "- " / "• " / "* " lines become a <ul>.
export function descriptionToHtml(text: string): string {
  const out: string[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.join("<br>")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list.length)
      out.push(`<ul>${list.map((li) => `<li>${li}</li>`).join("")}</ul>`);
    list = [];
  };
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    const bullet = line.match(/^[-•*]\s+(.*)$/);
    if (!line) {
      flushPara();
      flushList();
    } else if (bullet) {
      flushPara();
      list.push(escapeHtml(bullet[1]));
    } else {
      flushList();
      para.push(escapeHtml(line));
    }
  }
  flushPara();
  flushList();
  return out.join("");
}
