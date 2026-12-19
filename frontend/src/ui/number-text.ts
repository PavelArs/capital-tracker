/**
 * The text of an amount field (NumberInput). The form holds a plain decimal such as "-1234.5";
 * the field shows it with a comma between thousands, "-1,234.5". Commas are only on screen: what
 * the forms check and send is the plain text.
 */

const PLAIN = /^-?\d*(\.\d*)?$/;

export interface NumberEdit {
  /** The plain decimal after the edit. */
  value: string;
  /** How many of its characters come before the caret. */
  caret: number;
}

/** "1234567.891" → "1,234,567.891"; text that is not a plain decimal is shown as it is. */
export function groupThousands(plain: string): string {
  if (!PLAIN.test(plain)) return plain;
  const point = plain.indexOf('.');
  const whole = point < 0 ? plain : plain.slice(0, point);
  const sign = whole.startsWith('-') ? '-' : '';
  const digits = whole.slice(sign.length).replace(/\B(?=(\d{3})+$)/g, ',');
  return `${sign}${digits}${point < 0 ? '' : plain.slice(point)}`;
}

/** Where the caret goes in the shown text: after `count` plain characters, before a comma. */
export function caretAt(shown: string, count: number): number {
  let seen = 0;
  for (let index = 0; index < shown.length; index++) {
    if (seen === count) return index;
    if (shown[index] !== ',') seen++;
  }
  return shown.length;
}

/**
 * A number pasted or filled in at once: "1 234,56", "1,234.56", "1.234.567" or "0,5". With both
 * marks, the last one is the decimal point and the other groups thousands. A lone comma is the
 * decimal point too, unless it groups thousands the way the field shows them ("1,500" is fifteen
 * hundred, as the field would show 1500). Spaces, currency signs and letters are left out.
 */
export function readPasted(text: string): string {
  const body = text.replace(/\u2212/g, '-').replace(/[^\d.,-]/g, '');
  const comma = body.lastIndexOf(',');
  const point = body.lastIndexOf('.');
  let mark: ',' | '.' | null = null;
  if (comma >= 0 && point >= 0) mark = comma > point ? ',' : '.';
  else if (comma >= 0)
    mark = body.indexOf(',') === comma && !/^-?[1-9]\d{0,2},\d{3}$/.test(body) ? ',' : null;
  else if (point >= 0) mark = body.indexOf('.') === point ? '.' : null;
  const decimal = mark === null ? -1 : body.lastIndexOf(mark);
  let plain = '';
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (index === decimal) plain += '.';
    else if (char !== ',' && char !== '.') plain += char;
  }
  return plain;
}

/**
 * Keeps digits, one point (a leading one gets its zero) and, when the field takes it, a minus in
 * front. `caret` is an index in `text`; the result counts the kept characters before it.
 */
function tidy(text: string, caret: number, signed: boolean): NumberEdit {
  let value = '';
  let kept = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char >= '0' && char <= '9') value += char;
    else if (char === '.' && !value.includes('.'))
      value += value === '' || value === '-' ? '0.' : '.';
    else if (char === '-' && signed && value === '') value += char;
    if (index < caret) kept = value.length;
  }
  return { value, caret: kept };
}

/**
 * The plain decimal after one edit of the field. `shown` is the text the field showed; `text`
 * and `caret` are what the browser made of it. The text after the caret is the end of the old
 * text, so the edit is what lies between the two texts' common start and the caret. `from` is
 * where the selection started before the edit, when the browser said (beforeinput): a paste over
 * "1" that starts with "1" then still replaces the whole "1". `forward` is a Delete rather than
 * a Backspace.
 */
export function editNumber(
  shown: string,
  text: string,
  caret: number,
  {
    signed = false,
    from = Number.POSITIVE_INFINITY,
    forward = false,
  }: { signed?: boolean; from?: number; forward?: boolean } = {},
): NumberEdit {
  const after = text.length - caret;
  const end = shown.length - after;
  if (end < 0 || shown.slice(end) !== text.slice(caret)) {
    // Not an edit at the caret (an undo, a script): the whole text is read again.
    const value = tidy(readPasted(text), Number.POSITIVE_INFINITY, signed).value;
    return { value, caret: value.length };
  }
  let start = 0;
  const limit = Math.min(caret, end, from);
  while (start < limit && shown[start] === text[start]) start++;
  const inserted = text.slice(start, caret);
  let head = shown.slice(0, start).replaceAll(',', '');
  let tail = shown.slice(end).replaceAll(',', '');
  if (inserted === '' && start < end && shown.slice(start, end).replaceAll(',', '') === '') {
    // Deleting a thousands comma deletes the digit beside it, which is what the key meant.
    if (forward) tail = tail.slice(1);
    else head = head.slice(0, -1);
  }
  let typed = inserted.length === 1 ? inserted.replace(',', '.') : readPasted(inserted);
  // A point typed where the number has one already is not typed.
  if (head.includes('.') || tail.includes('.')) typed = typed.replaceAll('.', '');
  return tidy(head + typed + tail, head.length + typed.length, signed);
}
