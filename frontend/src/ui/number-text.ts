/**
 * The text of an amount field (NumberInput). The form holds a plain decimal such as "-1234.5";
 * the field shows it with a comma between thousands, "-1,234.5". Commas are only on screen: what
 * the forms check and send is the plain text.
 */

const PLAIN = /^-?\d*(\.\d*)?$/;
const GROUPED = /^-?[\d,]*(\.\d*)?$/;

export interface NumberEdit {
  /** The plain decimal after the edit. */
  value: string;
  /** How many of its characters come before the caret. */
  caret: number;
}

/** The selection just before an edit, as the browser reported it (beforeinput). */
export interface SelectionRange {
  start: number;
  end: number;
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

/** Full-width digits (from some keyboards) as plain ones, and the minus sign as a hyphen. */
const ascii = (text: string) =>
  text
    .replace(/[\uff10-\uff19]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/\u2212/g, '-');

/** One number with words or signs around it: "$ 1,250.00", "−0,5 %", "1 234,56 ₽". */
const ONE_NUMBER = /^[^\d-]*(-?)[^\d-]*?(\d(?:[\d.,'\s]*\d)?[.,]?)[^\d]*$/;
const GROUPS = /^\d{1,3}(,\d{3})+$|^\d{1,3}(\.\d{3})+$/;

/**
 * A number pasted or filled in at once: "1 234,56", "1,234.56", "1.234.567" or "0,5". With both
 * marks, the last one is the decimal point and the other groups thousands. A lone comma is the
 * decimal point too, unless it groups thousands the way the field shows them ("1,500" is fifteen
 * hundred, as the field shows 1500). Words and signs around the number are left out. Text that is
 * not one number ("5 x 100", "2024-01-05", "1e-7"), marks that do not group thousands, or a minus
 * in a field that takes none give null: the field then stays as it was.
 */
export function readPasted(text: string, signed = false): string | null {
  const match = ONE_NUMBER.exec(ascii(text));
  if (!match || (match[1] && !signed)) return null;
  const run = match[2].replace(/[\s']/g, '');
  const comma = run.lastIndexOf(',');
  const point = run.lastIndexOf('.');
  let decimal = -1;
  if (comma >= 0 && point >= 0) decimal = Math.max(comma, point);
  else if (comma >= 0)
    decimal = run.indexOf(',') === comma && !/^[1-9]\d{0,2},\d{3}$/.test(run) ? comma : -1;
  else if (point >= 0) decimal = run.indexOf('.') === point ? point : -1;
  const whole = decimal < 0 ? run : run.slice(0, decimal);
  const fraction = decimal < 0 ? '' : run.slice(decimal + 1);
  if (/[.,]/.test(fraction) || (/[.,]/.test(whole) && !GROUPS.test(whole))) return null;
  return `${match[1]}${whole.replace(/[.,]/g, '')}${decimal < 0 ? '' : `.${fraction}`}`;
}

/**
 * One key typed. Either mark is the decimal point, and so are the keys that carry them on an
 * English layout when a Russian one is on (б and ю).
 */
const typedKey = (key: string) => (/^[.,бюБЮ]$/.test(key) ? '.' : ascii(key));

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

/** The field as it was, with the caret after the first `index` characters of the shown text. */
function unchanged(shown: string, index: number): NumberEdit {
  const grouped = GROUPED.test(shown);
  const plain = (text: string) => (grouped ? text.replaceAll(',', '') : text);
  return { value: plain(shown), caret: plain(shown.slice(0, index)).length };
}

/**
 * The plain decimal after one edit of the field. `shown` is the text the field showed; `text`
 * and `caret` are what the browser made of it.
 *
 * Typing, deleting and pasting change the text at the caret, so the text after the caret is the
 * end of the old text and the edit is what lies between the two texts' common start and the
 * caret; `selection` (from beforeinput) says where that start is when the new text happens to
 * begin like the old one. `whole` is a change that replaced the whole text at once (a script, an
 * autofill): it is read afresh. `forward` is a Delete rather than a Backspace.
 */
export function editNumber(
  shown: string,
  text: string,
  caret: number,
  {
    signed = false,
    selection,
    whole = false,
    forward = false,
  }: { signed?: boolean; selection?: SelectionRange; whole?: boolean; forward?: boolean } = {},
): NumberEdit {
  const after = text.length - caret;
  const end = shown.length - after;
  if (whole || end < 0 || shown.slice(end) !== text.slice(caret)) {
    if (text.trim() === '') return { value: '', caret: 0 };
    const read = readPasted(text, signed);
    if (read === null) return unchanged(shown, shown.length);
    return tidy(read, Number.POSITIVE_INFINITY, signed);
  }
  let start = 0;
  const limit = Math.min(caret, end, selection?.start ?? Number.POSITIVE_INFINITY);
  while (start < limit && shown[start] === text[start]) start++;
  const inserted = text.slice(start, caret);
  let head = shown.slice(0, start).replaceAll(',', '');
  let tail = shown.slice(end).replaceAll(',', '');
  const collapsed = !selection || selection.start === selection.end;
  if (inserted === '' && start < end && shown.slice(start, end).replaceAll(',', '') === '') {
    // Backspace or Delete beside a thousands comma deletes the digit beyond it, which is what the
    // key meant; a comma selected on its own and deleted leaves the number as it was.
    if (!collapsed) return unchanged(shown, start);
    if (forward) tail = tail.slice(1);
    else head = head.slice(0, -1);
  }
  const typed = inserted.length > 1 ? readPasted(inserted, signed) : typedKey(inserted);
  if (typed === null) return unchanged(shown, end);
  // A point typed where the number has one already is not typed.
  const point = head.includes('.') || tail.includes('.');
  const kept = point ? typed.replaceAll('.', '') : typed;
  return tidy(head + kept + tail, head.length + kept.length, signed);
}

/** How many plain characters (not the thousands commas) come before `index` in the shown text. */
export const plainCaret = (shown: string, index: number) =>
  shown.slice(0, index).replaceAll(',', '').length;

/** One state of an amount field, for undo: its plain value and where the caret was in it. */
export type NumberStep = NumberEdit;

/**
 * An amount field's own undo history (the field rewrites its text, so the browser keeps none). A
 * run of typing, or of deleting, at the caret is one step, as in the browser's own fields; a
 * paste, a replaced selection or a moved caret (`cut`) starts a new one. A value the form set in
 * between (not an edit the history saw) starts the history afresh, as a script's write does in a
 * browser.
 */
export class NumberHistory {
  private readonly past: NumberStep[] = [];
  private readonly future: NumberStep[] = [];
  private run: { kind: 'type' | 'delete'; after: NumberStep } | null = null;
  // The value the last edit, undo or redo left; null before the first.
  private at: string | null = null;

  /**
   * An edit from `before` to `after`. `kind` is null for anything but typing or deleting; `fresh`
   * when it replaced a selection, so it starts a step that the typing after it joins.
   */
  record(before: NumberStep, after: NumberStep, kind: 'type' | 'delete' | null, fresh = false) {
    if (before.value !== this.at) this.forget();
    const run = this.run;
    const joins =
      !fresh &&
      kind !== null &&
      run?.kind === kind &&
      run.after.value === before.value &&
      run.after.caret === before.caret;
    if (!joins) this.past.push(before);
    this.future.length = 0;
    this.run = kind === null ? null : { kind, after };
    this.at = after.value;
  }

  /** The field now holds `value`: when no edit, undo or redo of the history put it there, the form did. */
  seen(value: string) {
    if (value === this.at) return;
    this.forget();
    this.at = value;
  }

  /** The step to go back to from `now`, or null when there is none. */
  undo(now: NumberStep): NumberStep | null {
    return this.move(this.past, this.future, now);
  }

  /** The step an undo left, or null when there is none. */
  redo(now: NumberStep): NumberStep | null {
    return this.move(this.future, this.past, now);
  }

  private move(from: NumberStep[], to: NumberStep[], now: NumberStep): NumberStep | null {
    if (now.value !== this.at) this.forget();
    const step = from.pop();
    if (!step) return null;
    to.push(now);
    this.run = null;
    this.at = step.value;
    return step;
  }

  /** The caret moved: the next keystroke starts a step of its own, even where the run ended. */
  cut() {
    this.run = null;
  }

  private forget() {
    this.past.length = 0;
    this.future.length = 0;
    this.run = null;
  }
}
