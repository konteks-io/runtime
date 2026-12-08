/**
 * The text between a TOML table header's brackets, exactly as
 * `/^\s*\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/.exec(line)?.[1]` gives it, in
 * linear time. Run as a regular expression, a header that never closes after a
 * long run of whitespace backtracks cubically, and a repository can supply
 * the config line.
 *
 * The candidate starts are tried in the order the expression tries them: with
 * the optional second `[` taken first, then the whitespace after it from
 * longest to none. Each start takes the shortest content after which the rest
 * of the line is a closing bracket, optional whitespace and an optional
 * comment, without crossing a line break.
 */
export function tableHeaderContent(line: string): string | undefined {
  const scan = scanLine(line);
  const open = scan.spaceEnd[0]!;
  if (line[open] !== "[") return undefined;
  for (const start of contentStarts(line, open + 1, scan)) {
    const end = scan.nextClose[start + 1];
    if (end !== undefined && end <= scan.lineBreak[start]!) return line.slice(start, end);
  }
  return undefined;
}

interface LineScan {
  /** End of the whitespace run starting at each index. */
  spaceEnd: number[];
  /** First line break at or after each index, or the line length. */
  lineBreak: number[];
  /** First index at or after each index where the closing part can start. */
  nextClose: (number | undefined)[];
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;
const WHITESPACE = /\s/;

function scanLine(line: string): LineScan {
  const size = line.length;
  const spaceEnd: number[] = new Array<number>(size + 1);
  const lineBreak: number[] = new Array<number>(size + 1);
  spaceEnd[size] = size;
  lineBreak[size] = size;
  for (let index = size - 1; index >= 0; index--) {
    const char = line[index]!;
    spaceEnd[index] = WHITESPACE.test(char) ? spaceEnd[index + 1]! : index;
    lineBreak[index] = LINE_BREAK.test(char) ? index : lineBreak[index + 1]!;
  }
  const scan: LineScan = { spaceEnd, lineBreak, nextClose: new Array(size + 2) };
  for (let index = size; index >= 0; index--) {
    scan.nextClose[index] = closesAt(line, index, scan) ? index : scan.nextClose[index + 1];
  }
  return scan;
}

/** `\s*\]\]?\s*(?:#.*)?$` matches from `index`. */
function closesAt(line: string, index: number, scan: LineScan): boolean {
  const bracket = scan.spaceEnd[index]!;
  if (line[bracket] !== "]") return false;
  return (
    endsAt(line, bracket + 1, scan) ||
    (line[bracket + 1] === "]" && endsAt(line, bracket + 2, scan))
  );
}

/** `\s*(?:#.*)?$` matches from `index`. */
function endsAt(line: string, index: number, scan: LineScan): boolean {
  const rest = scan.spaceEnd[index]!;
  return rest === line.length || (line[rest] === "#" && scan.lineBreak[rest + 1] === line.length);
}

/** Where the content may start after the first `[`, in the expression's order. */
function* contentStarts(line: string, afterOpen: number, scan: LineScan): Generator<number> {
  const skips = line[afterOpen] === "[" ? [afterOpen + 1, afterOpen] : [afterOpen];
  for (const from of skips) {
    for (let start = scan.spaceEnd[from]!; start >= from; start--) yield start;
  }
}
