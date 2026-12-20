import { describe, expect, it } from 'vitest';
import {
  caretAt,
  editNumber,
  groupThousands,
  NumberHistory,
  plainCaret,
  readPasted,
} from './number-text';

describe('number-text: plain decimals for amount fields', () => {
  it('NUM-GROUP: groups the whole part only, and leaves other text as it is', () => {
    expect(groupThousands('')).toBe('');
    expect(groupThousands('999')).toBe('999');
    expect(groupThousands('1000')).toBe('1,000');
    expect(groupThousands('1234567.8912')).toBe('1,234,567.8912');
    expect(groupThousands('-1234.')).toBe('-1,234.');
    expect(groupThousands('0.000001')).toBe('0.000001');
    expect(groupThousands('n/a')).toBe('n/a');
  });

  it('NUM-CARET: places the caret after a count of plain characters, before a comma', () => {
    expect(caretAt('12,000', 0)).toBe(0);
    expect(caretAt('12,000', 2)).toBe(2);
    expect(caretAt('12,000', 3)).toBe(4);
    expect(caretAt('-1,234', 1)).toBe(1);
    expect(caretAt('1,234', 9)).toBe(5);
  });

  it('NUM-PASTE: reads either mark as the decimal point', () => {
    expect(readPasted('1 234,56')).toBe('1234.56');
    expect(readPasted('1\u00a0234,56')).toBe('1234.56');
    expect(readPasted('1.234,56')).toBe('1234.56');
    expect(readPasted('1,234.56')).toBe('1234.56');
    expect(readPasted('1,234,567')).toBe('1234567');
    expect(readPasted('1.234.567')).toBe('1234567');
    expect(readPasted('0,5')).toBe('0.5');
    expect(readPasted('12,5')).toBe('12.5');
    expect(readPasted('1234,567')).toBe('1234.567');
    expect(readPasted('1,500')).toBe('1500');
    expect(readPasted('\u22120,5 %', true)).toBe('-0.5');
    expect(readPasted('$ 1,250.00')).toBe('1250.00');
    expect(readPasted('1 234,56 \u20bd')).toBe('1234.56');
    expect(readPasted('\uff11\uff12,\uff15')).toBe('12.5');
  });

  it('NUM-PASTE: text that is not one number is not read, nor a minus where none is taken', () => {
    for (const text of [
      '5 x 100',
      '2024-01-05',
      '1e-7',
      '0.5 BTC ($42,526.67)',
      '1,2,3',
      '12,34.5',
      'abc',
      '',
    ]) {
      expect(readPasted(text), text).toBeNull();
    }
    expect(readPasted('-500')).toBeNull();
    expect(readPasted('-500', true)).toBe('-500');
  });

  it('NUM-POINT: a typed comma is the decimal point; a second point is not typed', () => {
    expect(editNumber('1', '1,', 2)).toEqual({ value: '1.', caret: 2 });
    expect(editNumber('', ',', 1)).toEqual({ value: '0.', caret: 2 });
    expect(editNumber('1.5', '1.5,', 4)).toEqual({ value: '1.5', caret: 3 });
    // The point typed before the existing one is the one left out.
    expect(editNumber('15.5', '1.5.5', 2)).toEqual({ value: '15.5', caret: 1 });
  });

  it('NUM-CARET: an edit inside grouped text keeps the caret beside it', () => {
    expect(editNumber('1,000', '12,000', 2)).toEqual({ value: '12000', caret: 2 });
    expect(editNumber('1,000', '1,5000', 3)).toEqual({ value: '15000', caret: 2 });
    expect(editNumber('1,234', '1234', 1)).toEqual({ value: '234', caret: 0 });
    expect(editNumber('1,234', '1234', 1, { forward: true })).toEqual({ value: '134', caret: 1 });
    expect(editNumber('1,111', '1,11', 4)).toEqual({ value: '111', caret: 3 });
    expect(editNumber('12,345', '15', 1)).toEqual({ value: '15', caret: 1 });
  });

  it('NUM-PASTE: a paste over a selection replaces just that selection', () => {
    // "1" selected whole and "1,500" pasted: without the selection start the common "1"
    // would hide that the comma came with the paste.
    expect(editNumber('1', '1,500', 5, { selection: { start: 0, end: 1 } })).toEqual({
      value: '1500',
      caret: 4,
    });
    // Pasted text that is not one number leaves the field as it was.
    expect(editNumber('5', '5 x 100', 7, { selection: { start: 0, end: 1 } })).toEqual({
      value: '5',
      caret: 1,
    });
    expect(editNumber('5', '5-500', 5)).toEqual({ value: '5', caret: 1 });
    expect(editNumber('1,000', '1,0002,5', 8)).toEqual({ value: '10002.5', caret: 7 });
  });

  it('NUM-ONLY-NUMBER: drops what is not part of a number; a minus only when signed', () => {
    expect(editNumber('12', '12a', 3)).toEqual({ value: '12', caret: 2 });
    expect(editNumber('', '-', 1)).toEqual({ value: '', caret: 0 });
    expect(editNumber('', '-', 1, { signed: true })).toEqual({ value: '-', caret: 1 });
    expect(editNumber('5', '5-', 2, { signed: true })).toEqual({ value: '5', caret: 1 });
    expect(editNumber('-', '-,', 2, { signed: true })).toEqual({ value: '-0.', caret: 3 });
  });

  it('NUM-WHOLE: a text set all at once (a script, an autofill) is read afresh', () => {
    expect(editNumber('1,234', '9 876,5', 3)).toEqual({ value: '9876.5', caret: 6 });
    // The new text begins like the old one, yet it is one new number, not "1" with ",500" after.
    expect(editNumber('1', '1,500', 5, { whole: true })).toEqual({ value: '1500', caret: 4 });
    expect(editNumber('1,000', '10,000', 6, { whole: true })).toEqual({ value: '10000', caret: 5 });
    expect(editNumber('1,000', '', 0, { whole: true })).toEqual({ value: '', caret: 0 });
    expect(editNumber('1,000', 'n/a', 3, { whole: true })).toEqual({ value: '1000', caret: 4 });
  });

  it('NUM-POINT: on a Russian layout the keys of the marks (б, ю) write the point; full-width digits count', () => {
    expect(editNumber('12', '12ю', 3)).toEqual({ value: '12.', caret: 3 });
    expect(editNumber('12', '12Б', 3)).toEqual({ value: '12.', caret: 3 });
    expect(editNumber('1', '1\uff12', 2)).toEqual({ value: '12', caret: 2 });
  });

  it('NUM-CARET: a thousands comma selected on its own and deleted leaves the number', () => {
    expect(editNumber('1,234', '1234', 1, { selection: { start: 1, end: 2 } })).toEqual({
      value: '1234',
      caret: 1,
    });
  });

  it('NUM-UNDO: counts the caret in the plain value, past the thousands commas', () => {
    expect(plainCaret('1,234.5', 0)).toBe(0);
    expect(plainCaret('1,234.5', 2)).toBe(1);
    expect(plainCaret('1,234.5', 7)).toBe(6);
  });

  it('NUM-UNDO: a run of typing at the caret is one step, a run of deleting another', () => {
    const history = new NumberHistory();
    history.record({ value: '', caret: 0 }, { value: '1', caret: 1 }, 'type');
    history.record({ value: '1', caret: 1 }, { value: '15', caret: 2 }, 'type');
    history.record({ value: '15', caret: 2 }, { value: '1', caret: 1 }, 'delete');
    expect(history.undo({ value: '1', caret: 1 })).toEqual({ value: '15', caret: 2 });
    expect(history.undo({ value: '15', caret: 2 })).toEqual({ value: '', caret: 0 });
    expect(history.undo({ value: '', caret: 0 })).toBeNull();
    expect(history.redo({ value: '', caret: 0 })).toEqual({ value: '15', caret: 2 });
    expect(history.redo({ value: '15', caret: 2 })).toEqual({ value: '1', caret: 1 });
    expect(history.redo({ value: '1', caret: 1 })).toBeNull();
  });

  it('NUM-UNDO: a moved caret, a paste or an undo in between starts a new step', () => {
    const history = new NumberHistory();
    history.record({ value: '', caret: 0 }, { value: '12', caret: 2 }, 'type');
    // The caret went to the front before the next digit.
    history.record({ value: '12', caret: 0 }, { value: '912', caret: 1 }, 'type');
    history.record({ value: '912', caret: 1 }, { value: '500', caret: 3 }, null);
    history.record({ value: '500', caret: 3 }, { value: '5007', caret: 4 }, 'type');
    expect(history.undo({ value: '5007', caret: 4 })).toEqual({ value: '500', caret: 3 });
    expect(history.undo({ value: '500', caret: 3 })).toEqual({ value: '912', caret: 1 });
    expect(history.undo({ value: '912', caret: 1 })).toEqual({ value: '12', caret: 0 });
    // Typing after an undo is a new run, and it drops what could have been brought back.
    history.record({ value: '12', caret: 2 }, { value: '123', caret: 3 }, 'type');
    expect(history.redo({ value: '123', caret: 3 })).toBeNull();
    expect(history.undo({ value: '123', caret: 3 })).toEqual({ value: '12', caret: 2 });
    expect(history.undo({ value: '12', caret: 2 })).toEqual({ value: '', caret: 0 });
  });

  it('NUM-UNDO: a value the form set in between starts the history afresh', () => {
    const history = new NumberHistory();
    history.record({ value: '', caret: 0 }, { value: '12', caret: 2 }, 'type');
    // The form put 40 in the field; the owner's 12 is not one undo away.
    expect(history.undo({ value: '40', caret: 2 })).toBeNull();
    history.record({ value: '40', caret: 2 }, { value: '405', caret: 3 }, 'type');
    expect(history.undo({ value: '405', caret: 3 })).toEqual({ value: '40', caret: 2 });
    expect(history.undo({ value: '40', caret: 2 })).toBeNull();
  });

  it('NUM-UNDO: the field tells the history each value it shows; one the history did not make forgets it', () => {
    const history = new NumberHistory();
    history.seen('');
    history.record({ value: '', caret: 0 }, { value: '12', caret: 2 }, 'type');
    history.seen('12');
    expect(history.undo({ value: '12', caret: 2 })).toEqual({ value: '', caret: 0 });
    history.seen('');
    expect(history.redo({ value: '', caret: 0 })).toEqual({ value: '12', caret: 2 });
    // The form sets 40, then 12 again: the typing before it is gone all the same.
    history.seen('40');
    history.seen('12');
    expect(history.undo({ value: '12', caret: 2 })).toBeNull();
  });

  it('NUM-UNDO: a caret move ends the run, even when the caret comes back to where it was', () => {
    const history = new NumberHistory();
    history.record({ value: '', caret: 0 }, { value: '12', caret: 2 }, 'type');
    history.cut();
    history.record({ value: '12', caret: 2 }, { value: '123', caret: 3 }, 'type');
    expect(history.undo({ value: '123', caret: 3 })).toEqual({ value: '12', caret: 2 });
    expect(history.undo({ value: '12', caret: 2 })).toEqual({ value: '', caret: 0 });
  });

  it('NUM-UNDO: typing over a selection starts a step that the typing after it joins', () => {
    const history = new NumberHistory();
    history.record({ value: '5', caret: 1 }, { value: '57', caret: 2 }, 'type');
    history.record({ value: '57', caret: 0 }, { value: '8', caret: 1 }, 'type', true);
    history.record({ value: '8', caret: 1 }, { value: '89', caret: 2 }, 'type');
    expect(history.undo({ value: '89', caret: 2 })).toEqual({ value: '57', caret: 0 });
    expect(history.undo({ value: '57', caret: 0 })).toEqual({ value: '5', caret: 1 });
  });
});
