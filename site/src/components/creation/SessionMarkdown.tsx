import { Fragment, type ReactNode } from "react";
import "./SessionMarkdown.css";

type CellAlign = "left" | "center" | "right";

type ClassifiedLink =
  | { kind: "external"; href: string }
  | { kind: "uri-pill"; raw: string }
  | { kind: "plain" };

function stripLinkTitle(rawInsideParens: string): string {
  const trimmed = rawInsideParens.trim();
  if (trimmed.startsWith("<") && trimmed.includes(">")) {
    return trimmed.slice(1, trimmed.indexOf(">")).trim();
  }
  const titleMatch = /^(\S+)\s+(?:"[^"]*"|'[^']*')$/.exec(trimmed);
  return (titleMatch ? titleMatch[1] : trimmed).trim();
}

export function classifyMarkdownHref(rawTarget: string): ClassifiedLink {
  const cleaned = stripLinkTitle(rawTarget);
  if (!cleaned) return { kind: "plain" };

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return { kind: "plain" };
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto === "https:" || proto === "http:") {
    return { kind: "external", href: parsed.href };
  }
  if (proto === "file:" || proto === "conversation:") {
    return { kind: "uri-pill", raw: cleaned };
  }
  return { kind: "plain" };
}

export function extractSafeImageBasename(alt: string, rawSrc: string): string {
  const cleanedSrc = stripLinkTitle(rawSrc).split(/[?#]/)[0].replace(/\\/g, "/");
  const segments = cleanedSrc.split("/").filter(Boolean);
  let candidate = segments.length > 0 ? segments[segments.length - 1] : "";
  if (candidate) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      // keep raw segment if percent-decoding fails
    }
  }
  const fallback = alt.trim() || "attachment";
  const chosen = (candidate.trim() || fallback).replace(/[\u0000-\u001f\u007f]/g, "");
  return chosen.length > 72 ? `${chosen.slice(0, 69)}...` : chosen;
}

function findClosingBracket(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const BARE_URL_RE = /^https?:\/\/[^\s<>()[\]"'`]+/;

function trimTrailingUrlPunct(url: string): { core: string; trailing: string } {
  let end = url.length;
  while (end > 0 && /[.,;:!?，。；：！？]/.test(url[end - 1])) {
    end -= 1;
  }
  return { core: url.slice(0, end), trailing: url.slice(end) };
}

function renderInline(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (!text) return [];
  if (depth > 6) return [text];

  const nodes: ReactNode[] = [];
  let buf = "";
  let i = 0;
  let seq = 0;

  const flushBuf = () => {
    if (buf) {
      nodes.push(buf);
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // 1. Inline backtick code span (supports multi-backtick delimiters)
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const delim = "`".repeat(tickLen);
      const closeIdx = text.indexOf(delim, i + tickLen);
      if (closeIdx !== -1) {
        flushBuf();
        let codeContent = text.slice(i + tickLen, closeIdx);
        if (
          codeContent.length >= 2 &&
          codeContent.startsWith(" ") &&
          codeContent.endsWith(" ") &&
          codeContent.trim().length > 0
        ) {
          codeContent = codeContent.slice(1, -1);
        }
        seq += 1;
        nodes.push(
          <code key={`${keyPrefix}-code-${seq}`} className="session-md-inline-code">
            {codeContent}
          </code>,
        );
        i = closeIdx + tickLen;
        continue;
      }
      buf += delim;
      i += tickLen;
      continue;
    }

    // 2. Image syntax ![alt](src) -> NEVER render <img>
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findClosingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          flushBuf();
          const alt = text.slice(i + 2, closeBracket);
          const src = text.slice(closeBracket + 2, closeParen);
          const badgeName = extractSafeImageBasename(alt, src);
          seq += 1;
          nodes.push(
            <span
              key={`${keyPrefix}-img-${seq}`}
              className="session-md-image-badge"
              data-testid="session-md-image-badge"
            >
              {`[图片附件: ${badgeName}]`}
            </span>,
          );
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 3. Link syntax [label](href)
    if (ch === "[") {
      const closeBracket = findClosingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosingParen(text, closeBracket + 1);
        if (closeParen !== -1) {
          flushBuf();
          const rawLabel = text.slice(i + 1, closeBracket);
          const rawHref = text.slice(closeBracket + 2, closeParen);
          const classified = classifyMarkdownHref(rawHref);
          seq += 1;
          if (classified.kind === "external") {
            nodes.push(
              <a
                key={`${keyPrefix}-lnk-${seq}`}
                href={classified.href}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="session-md-link"
              >
                {renderInline(rawLabel || classified.href, `${keyPrefix}-lnkl-${seq}`, depth + 1)}
              </a>,
            );
          } else if (classified.kind === "uri-pill") {
            const pillText = rawLabel.trim() || classified.raw;
            nodes.push(
              <code
                key={`${keyPrefix}-uri-${seq}`}
                className="session-md-uri-pill"
                title={classified.raw}
              >
                {pillText}
              </code>,
            );
          } else {
            nodes.push(
              <span key={`${keyPrefix}-ulnk-${seq}`} className="session-md-unsafe-link">
                {renderInline(rawLabel, `${keyPrefix}-ulnkl-${seq}`, depth + 1)}
              </span>,
            );
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 4. Bold **...**
    if (ch === "*" && text[i + 1] === "*") {
      const closeBold = text.indexOf("**", i + 2);
      if (closeBold !== -1 && closeBold > i + 2) {
        flushBuf();
        const inner = text.slice(i + 2, closeBold);
        seq += 1;
        nodes.push(
          <strong key={`${keyPrefix}-b-${seq}`}>
            {renderInline(inner, `${keyPrefix}-bi-${seq}`, depth + 1)}
          </strong>,
        );
        i = closeBold + 2;
        continue;
      }
    }

    // 5. Strikethrough ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const closeDel = text.indexOf("~~", i + 2);
      if (closeDel !== -1 && closeDel > i + 2) {
        flushBuf();
        const inner = text.slice(i + 2, closeDel);
        seq += 1;
        nodes.push(
          <del key={`${keyPrefix}-d-${seq}`}>
            {renderInline(inner, `${keyPrefix}-di-${seq}`, depth + 1)}
          </del>,
        );
        i = closeDel + 2;
        continue;
      }
    }

    // 6. Italic *...* (avoid matching mid-word multiplication like 3*4)
    if (
      ch === "*" &&
      text[i + 1] !== "*" &&
      text[i + 1] !== " " &&
      text[i + 1] !== undefined
    ) {
      const closeIt = text.indexOf("*", i + 1);
      if (closeIt !== -1 && closeIt > i + 1 && text[closeIt - 1] !== " ") {
        flushBuf();
        const inner = text.slice(i + 1, closeIt);
        seq += 1;
        nodes.push(
          <em key={`${keyPrefix}-em-${seq}`}>
            {renderInline(inner, `${keyPrefix}-emi-${seq}`, depth + 1)}
          </em>,
        );
        i = closeIt + 1;
        continue;
      }
    }

    // 7. Bare http:// or https:// URL
    if (
      (ch === "h" || ch === "H") &&
      (i === 0 || /[\s([\u3000-\u303f\uff00-\uffef]/.test(text[i - 1]))
    ) {
      const match = BARE_URL_RE.exec(text.slice(i));
      if (match) {
        const { core, trailing } = trimTrailingUrlPunct(match[0]);
        const classified = classifyMarkdownHref(core);
        if (classified.kind === "external") {
          flushBuf();
          seq += 1;
          nodes.push(
            <a
              key={`${keyPrefix}-autolnk-${seq}`}
              href={classified.href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="session-md-link"
            >
              {core}
            </a>,
          );
          if (trailing) {
            buf += trailing;
          }
          i += match[0].length;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }

  flushBuf();
  return nodes;
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let cur = "";
  let inTicks = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inTicks = !inTicks;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inTicks) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableDelimiter(line: string, expectedCols: number): CellAlign[] | null {
  if (!line.includes("|") || !line.includes("-")) return null;
  const rawCells = splitTableCells(line);
  if (rawCells.length !== expectedCols || expectedCols < 1) return null;

  const aligns: CellAlign[] = [];
  for (const cell of rawCells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const startsColon = cell.startsWith(":");
    const endsColon = cell.endsWith(":");
    if (startsColon && endsColon) aligns.push("center");
    else if (endsColon) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)$/;
const HEADING_RE = /^[ \t]*(#{1,6})[ \t]+(.+?)[ \t]*#*$/;
const HR_RE = /^[ \t]*(?:-\s*-\s*-[-\s]*|\*\s*\*\s*\*[\*\s]*|_\s*_\s*_[_\s]*)$/;
const UL_ITEM_RE = /^[ \t]*[-*+][ \t]+(.*)$/;
const OL_ITEM_RE = /^[ \t]*(\d+)\.[ \t]+(.*)$/;
const QUOTE_LINE_RE = /^[ \t]*>[ \t]?(.*)$/;

function renderBlocks(markdown: string, keyPrefix = "md"): ReactNode[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fenceChars = fenceMatch[1];
      const fenceChar = fenceChars[0];
      const fenceLen = fenceChars.length;
      const lang = fenceMatch[2].trim().split(/\s+/)[0] || "";
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push(
        <div key={`${keyPrefix}-code-${i}`} className="session-md-codewrap">
          {lang && <div className="session-md-codehead">{lang}</div>}
          <pre className="session-md-pre">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // 2. ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const content = renderInline(text, `${keyPrefix}-h-${i}`);
      if (level === 1) {
        blocks.push(
          <h3 key={`${keyPrefix}-h1-${i}`} className="session-md-h1">
            {content}
          </h3>,
        );
      } else if (level === 2) {
        blocks.push(
          <h3 key={`${keyPrefix}-h2-${i}`} className="session-md-h2">
            {content}
          </h3>,
        );
      } else if (level === 3) {
        blocks.push(
          <h4 key={`${keyPrefix}-h3-${i}`} className="session-md-h3">
            {content}
          </h4>,
        );
      } else {
        blocks.push(
          <h5 key={`${keyPrefix}-h4-${i}`} className="session-md-h4">
            {content}
          </h5>,
        );
      }
      i += 1;
      continue;
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${i}`} className="session-md-hr" />);
      i += 1;
      continue;
    }

    // 4. GFM pipe table
    if (line.includes("|") && i + 1 < lines.length) {
      const headerCells = splitTableCells(line);
      const aligns = parseTableDelimiter(lines[i + 1], headerCells.length);
      if (aligns) {
        const bodyRows: string[][] = [];
        i += 2;
        while (
          i < lines.length &&
          lines[i].trim() !== "" &&
          lines[i].includes("|") &&
          !FENCE_OPEN_RE.test(lines[i])
        ) {
          const rowCells = splitTableCells(lines[i]);
          const normalizedRow = headerCells.map((_, colIdx) => rowCells[colIdx] ?? "");
          bodyRows.push(normalizedRow);
          i += 1;
        }
        blocks.push(
          <div key={`${keyPrefix}-tbl-${i}`} className="session-md-table-wrap">
            <table className="session-md-table">
              <thead>
                <tr>
                  {headerCells.map((cell, cIdx) => (
                    <th
                      key={`${keyPrefix}-th-${i}-${cIdx}`}
                      className={`is-align-${aligns[cIdx]}`}
                    >
                      {renderInline(cell, `${keyPrefix}-thc-${i}-${cIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              {bodyRows.length > 0 && (
                <tbody>
                  {bodyRows.map((row, rIdx) => (
                    <tr key={`${keyPrefix}-tr-${i}-${rIdx}`}>
                      {row.map((cell, cIdx) => (
                        <td
                          key={`${keyPrefix}-td-${i}-${rIdx}-${cIdx}`}
                          className={`is-align-${aligns[cIdx]}`}
                        >
                          {renderInline(cell, `${keyPrefix}-tdc-${i}-${rIdx}-${cIdx}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              )}
            </table>
          </div>,
        );
        continue;
      }
    }

    // 5. Blockquote
    const quoteMatch = QUOTE_LINE_RE.exec(line);
    if (quoteMatch) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = QUOTE_LINE_RE.exec(lines[i]);
        if (!m) break;
        quoteLines.push(m[1]);
        i += 1;
      }
      blocks.push(
        <blockquote key={`${keyPrefix}-q-${i}`} className="session-md-quote">
          {renderBlocks(quoteLines.join("\n"), `${keyPrefix}-qb-${i}`)}
        </blockquote>,
      );
      continue;
    }

    // 6. Unordered list
    if (UL_ITEM_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = UL_ITEM_RE.exec(lines[i]);
        if (!m) break;
        items.push(m[1]);
        i += 1;
      }
      blocks.push(
        <ul key={`${keyPrefix}-ul-${i}`} className="session-md-list">
          {items.map((item, idx) => (
            <li key={`${keyPrefix}-uli-${i}-${idx}`} className="session-md-li">
              {renderInline(item, `${keyPrefix}-ulc-${i}-${idx}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // 7. Ordered list
    const firstOl = OL_ITEM_RE.exec(line);
    if (firstOl) {
      const startNum = Number.parseInt(firstOl[1], 10) || 1;
      const items: string[] = [];
      while (i < lines.length) {
        const m = OL_ITEM_RE.exec(lines[i]);
        if (!m) break;
        items.push(m[2]);
        i += 1;
      }
      blocks.push(
        <ol
          key={`${keyPrefix}-ol-${i}`}
          start={startNum !== 1 ? startNum : undefined}
          className="session-md-list"
        >
          {items.map((item, idx) => (
            <li key={`${keyPrefix}-oli-${i}-${idx}`} className="session-md-li">
              {renderInline(item, `${keyPrefix}-olc-${i}-${idx}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // 8. Paragraph (collect contiguous non-special lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (
        !cur.trim() ||
        FENCE_OPEN_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        HR_RE.test(cur) ||
        QUOTE_LINE_RE.test(cur) ||
        UL_ITEM_RE.test(cur) ||
        OL_ITEM_RE.test(cur) ||
        (cur.includes("|") &&
          i + 1 < lines.length &&
          parseTableDelimiter(lines[i + 1], splitTableCells(cur).length) !== null)
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    blocks.push(
      <p key={`${keyPrefix}-p-${i}`} className="session-md-p">
        {paraLines.map((pLine, idx) => (
          <Fragment key={`${keyPrefix}-pl-${i}-${idx}`}>
            {idx > 0 && "\n"}
            {renderInline(pLine, `${keyPrefix}-plc-${i}-${idx}`)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return blocks;
}

export interface SessionMarkdownProps {
  content: string;
  className?: string;
}

export function SessionMarkdown({ content, className }: SessionMarkdownProps) {
  if (!content.trim()) return null;
  return (
    <div className={className ? `session-md ${className}` : "session-md"}>
      {renderBlocks(content)}
    </div>
  );
}
