const SYNTAX = /`+|\n|@[\w-]*/g;
const WORD = /[\p{L}\p{N}_]/u;
const EMBEDDED = /[\p{L}\p{N}_@./\\+%=-]/u;

export function mapMentions(text, visit) {
  let code = 0;
  let offset = 0;
  let result = '';
  for (const match of text.matchAll(SYNTAX)) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    const previous = text[start - 1] || '';
    result += text.slice(offset, start);
    const opening = token[0] === '`';
    const mention = token[0] === '@' && !code && !EMBEDDED.test(previous);
    if (opening) {
      if (!code) code = token.length;
      else if (token.length === code || (code >= 3 && token.length > code)) code = 0;
    } else if (token === '\n' && code < 3) {
      code = 0;
    }
    const next = text[end] || '';
    const literal = next === '/' || WORD.test(next) || (next === '.' && WORD.test(text[end + 1] || ''));
    result += mention && token.length > 1 && !literal ? (visit(token.slice(1), start, end) ?? token) : token;
    offset = end;
  }
  return result + text.slice(offset);
}

export function mentionTokens(text) {
  const tokens = [];
  mapMentions(text, (name, start, end) => {
    tokens.push({ name, start, end });
  });
  return tokens;
}

const LINE_START = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:#{1,6}[ \t]+)?[*_]{0,3}$/;
const BETWEEN = /^[*_]{0,3}[ \t]*(?:,|[&+]|and\b|e\b)?[ \t]*[*_]{0,3}$/;
const JOINED = /[&+]|and|e/;
// "@a5 asked for changes" tells what an agent did. None of these words can open an instruction.
const REPORT =
  /^[*_]{0,3}[ \t]+(?:already|also|has|já|também)?[ \t]*(?:reported|asked|requested|delivered|confirmed|found|finished|approved|completed|rejected|replied|said|relatou|informou|pediu|solicitou|entregou|confirmou|encontrou|terminou|concluiu|aprovou|reprovou|respondeu|corrigiu|disse)(?![\p{L}\p{N}_])/iu;

/**
 * Mentions that open a line and address the agent, alone or as a group ("@a2, @a3 ..."). A list marker, heading or
 * bold may come first. In "@a2 @a5 asked for changes" the message is only for @a2.
 */
export function lineMentionTokens(text) {
  const tokens = mentionTokens(text);
  const opening = [];
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i];
    if (!LINE_START.test(text.slice(text.lastIndexOf('\n', first.start - 1) + 1, first.start))) continue;
    const group = [first];
    let gap = '';
    for (let next = tokens[i + 1]; next; next = tokens[i + group.length]) {
      const between = text.slice(group.at(-1).end, next.start);
      if (!BETWEEN.test(between)) break;
      group.push(next);
      gap = between;
    }
    i += group.length - 1;
    if (REPORT.test(text.slice(group.at(-1).end))) {
      if (JOINED.test(gap)) continue;
      group.pop();
    }
    opening.push(...group);
  }
  return opening;
}

export function leadingMentionTokens(text) {
  const leading = [];
  let end = 0;
  for (const token of mentionTokens(text)) {
    if (!/^[\s,:]*$/.test(text.slice(end, token.start))) break;
    leading.push(token);
    end = token.end;
  }
  return leading;
}
