// UI labels and safe Markdown-to-DOM rendering helpers for t3-translate-bridge.
// Loaded inside `function (host) { "use strict"; ... }`. Do NOT use import/export.

function isZhUi() {
  try {
    const lang =
      (typeof document !== "undefined" && document.documentElement?.lang) ||
      (typeof navigator !== "undefined" && navigator.language) ||
      "";
    return String(lang).toLowerCase().startsWith("zh");
  } catch {
    return true;
  }
}

function t3tbT(zh, en) {
  return isZhUi() ? zh : en;
}

function formatBridgeError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return (
    raw
      .replace(/^Error invoking remote method '[^']*': (?:Error: )?(?:t3x: )?/i, "")
      .trim() || t3tbT("未知错误", "Unknown error")
  );
}

function modeShortLabel(mode) {
  if (mode === "only") return t3tbT("仅译文", "Translated");
  if (mode === "off") return t3tbT("翻译已关", "Off");
  return t3tbT("中⇄EN", "Bilingual");
}

function appendPlainOrCode(parent, text) {
  const str = String(text ?? "");
  const codeRe = /`([^`\n]+)`/g;
  let last = 0;
  let m;
  while ((m = codeRe.exec(str)) !== null) {
    if (m.index > last) parent.appendChild(document.createTextNode(str.slice(last, m.index)));
    const code = document.createElement("code");
    code.textContent = m[1];
    parent.appendChild(code);
    last = codeRe.lastIndex;
  }
  if (last < str.length) parent.appendChild(document.createTextNode(str.slice(last)));
}

function appendInlineMarkdown(parent, text) {
  const str = String(text ?? "");
  const tokenRe =
    /(`[^`\n]+`|\*\*(?:`[^`\n]+`|[^*\n])+\*\*|~~(?:`[^`\n]+`|[^~\n])+~~|\*(?:`[^`\n]+`|[^*\n])+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(str)) !== null) {
    if (match.index > lastIndex) {
      parent.appendChild(document.createTextNode(str.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith("`")) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith("**")) {
      const strong = document.createElement("strong");
      appendPlainOrCode(strong, token.slice(2, -2));
      parent.appendChild(strong);
    } else if (token.startsWith("~~")) {
      const del = document.createElement("del");
      appendPlainOrCode(del, token.slice(2, -2));
      parent.appendChild(del);
    } else if (token.startsWith("*")) {
      const em = document.createElement("em");
      appendPlainOrCode(em, token.slice(1, -1));
      parent.appendChild(em);
    } else if (match[2] && match[3]) {
      const a = document.createElement("a");
      appendPlainOrCode(a, match[2]);
      a.href = match[3];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parent.appendChild(a);
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < str.length) {
    parent.appendChild(document.createTextNode(str.slice(lastIndex)));
  }
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && !inCode && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/**
 * Safely renders Markdown into DOM nodes without innerHTML.
 * Line-by-line state machine handles fenced code blocks, headings, GFM tables,
 * horizontal rules, blockquotes, unordered/ordered lists (even without blank lines), and paragraphs.
 */
function renderMarkdownInto(container, markdown) {
  container.textContent = "";
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (3+ backticks or tildes; CommonMark §4.5: backtick info string cannot contain backticks)
    const openFence = matchOpeningCodeFence(line);
    if (openFence) {
      const fenceChar = openFence.char;
      const fenceLen = openFence.len;
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (isClosingCodeFence(cur, fenceChar, fenceLen)) {
          i += 1;
          break;
        }
        codeLines.push(cur);
        i += 1;
      }
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    // 2. Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      container.appendChild(document.createElement("hr"));
      i += 1;
      continue;
    }

    // 3. Heading (# .. ######)
    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const hEl = document.createElement(`h${headingMatch[1].length}`);
      appendInlineMarkdown(hEl, headingMatch[2].trim());
      container.appendChild(hEl);
      i += 1;
      continue;
    }

    // 4. GFM Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerCells = splitTableRow(line);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const tableWrap = document.createElement("div");
      tableWrap.className = "t3tb-table-wrap";
      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const headTr = document.createElement("tr");
      for (const cell of headerCells) {
        const th = document.createElement("th");
        appendInlineMarkdown(th, cell);
        headTr.appendChild(th);
      }
      thead.appendChild(headTr);
      table.appendChild(thead);

      if (bodyRows.length > 0) {
        const tbody = document.createElement("tbody");
        for (const row of bodyRows) {
          const tr = document.createElement("tr");
          for (let c = 0; c < headerCells.length; c += 1) {
            const td = document.createElement("td");
            appendInlineMarkdown(td, row[c] ?? "");
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
      }
      tableWrap.appendChild(table);
      container.appendChild(tableWrap);
      continue;
    }

    // 5. Blockquote
    if (/^\s*>/.test(line)) {
      const bq = document.createElement("blockquote");
      let firstBq = true;
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        if (!firstBq) bq.appendChild(document.createElement("br"));
        firstBq = false;
        appendInlineMarkdown(bq, lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      container.appendChild(bq);
      continue;
    }

    // 6. Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)[-*+]\s+(.*)$/);
        const li = document.createElement("li");
        const indentSpaces = m ? m[1].length : 0;
        if (indentSpaces >= 2) {
          li.style.marginLeft = `${Math.min(indentSpaces, 8) * 6}px`;
        }
        appendInlineMarkdown(li, m ? m[2] : lines[i]);
        ul.appendChild(li);
        i += 1;
      }
      container.appendChild(ul);
      continue;
    }

    // 7. Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)\d+\.\s+(.*)$/);
        const li = document.createElement("li");
        const indentSpaces = m ? m[1].length : 0;
        if (indentSpaces >= 2) {
          li.style.marginLeft = `${Math.min(indentSpaces, 8) * 6}px`;
        }
        appendInlineMarkdown(li, m ? m[2] : lines[i]);
        ol.appendChild(li);
        i += 1;
      }
      container.appendChild(ol);
      continue;
    }

    // 8. Paragraph — stops before blank lines or any block-level opener
    const p = document.createElement("p");
    let firstP = true;
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (!curTrim) break;
      if (
        !firstP &&
        (Boolean(matchOpeningCodeFence(cur)) ||
          /^\s{0,3}#{1,6}\s+/.test(cur) ||
          /^\s*>/.test(cur) ||
          /^\s*[-*+]\s+/.test(cur) ||
          /^\s*\d+\.\s+/.test(cur) ||
          /^(?:---+|\*\*\*+|___+)$/.test(curTrim) ||
          (cur.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])))
      ) {
        break;
      }
      if (!firstP) p.appendChild(document.createElement("br"));
      firstP = false;
      appendInlineMarkdown(p, cur);
      i += 1;
    }
    container.appendChild(p);
  }
}
