import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, type KeyboardEvent, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Affix, Input, NumberInput, Select, Textarea } from './inputs';

afterEach(cleanup);

describe('Input, Select, Textarea and Affix', () => {
  it('an amount is a text field with the decimal keypad and tabular figures, never type=number', () => {
    const ref = createRef<HTMLInputElement>();
    render(<NumberInput ref={ref} aria-label="Amount" value="" size="sm" aria-invalid />);
    const input = screen.getByRole('textbox', { name: 'Amount' });
    expect(input).toHaveAttribute('inputmode', 'decimal');
    expect(input).not.toHaveAttribute('type', 'number');
    expect(input).toHaveClass('ui-input', 'ui-input--sm', 'ui-num');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(ref.current).toBe(input);
  });

  it('keeps a caller inputMode and the mono class for addresses', () => {
    render(<Input aria-label="Address" mono inputMode="text" />);
    const input = screen.getByRole('textbox', { name: 'Address' });
    expect(input).toHaveClass('ui-input', 'ui-input--mono');
    expect(input).toHaveAttribute('inputmode', 'text');
  });

  it('a select and a textarea keep their native roles', () => {
    render(
      <>
        <Select aria-label="Currency" defaultValue="USD">
          <option>USD</option>
          <option>RUB</option>
        </Select>
        <Textarea aria-label="Comment" />
      </>,
    );
    expect(screen.getByRole('combobox', { name: 'Currency' })).toHaveValue('USD');
    expect(screen.getByRole('textbox', { name: 'Comment' })).toHaveClass('ui-input', 'ui-textarea');
  });

  it('an affix shows the unit after the field, where it can be read', () => {
    render(
      <Affix suffix="USD per 1 BTC" wide>
        <NumberInput aria-label="Price" value="" />
      </Affix>,
    );
    const unit = screen.getByText('USD per 1 BTC');
    expect(unit).toHaveClass('ui-affix__suffix');
    expect(unit).not.toHaveAttribute('aria-hidden');
    expect(unit.parentElement).toHaveClass('ui-affix', 'ui-affix--wide');
  });
});

/** An amount field held by its form, as every dialog holds one; `values` records what it was told. */
function Amount({
  initial = '',
  signed = false,
  onKeyDown,
}: {
  initial?: string;
  signed?: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <NumberInput
        aria-label="Amount"
        value={value}
        signed={signed}
        onKeyDown={onKeyDown}
        onValueChange={(next) => {
          values.push(next);
          setValue(next);
        }}
      />
      <output aria-label="Plain value">{value}</output>
      <button type="button" onClick={() => setValue('40')}>
        Use 40
      </button>
      <button type="button" onClick={() => setValue('12')}>
        Use 12
      </button>
    </>
  );
}
let values: string[] = [];
const plain = () => screen.getByRole('status', { name: 'Plain value' }).textContent;
const field = () => screen.getByRole('textbox', { name: 'Amount' }) as HTMLInputElement;

describe('NumberInput: amounts as the owner types them', () => {
  afterEach(() => {
    values = [];
  });

  it('NUM-POINT: a comma or a point typed writes the decimal point', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '1,5');
    expect(field()).toHaveValue('1.5');
    expect(plain()).toBe('1.5');
    await user.clear(field());
    await user.type(field(), '2.25');
    expect(field()).toHaveValue('2.25');
    await user.clear(field());
    // A point typed first gets its zero; a second one is not typed.
    await user.type(field(), ',5,3.');
    expect(field()).toHaveValue('0.53');
    expect(plain()).toBe('0.53');
  });

  it('NUM-GROUP: the field puts a comma between thousands while its value stays plain', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '1234567,891');
    expect(field()).toHaveValue('1,234,567.891');
    expect(plain()).toBe('1234567.891');
    expect(values).toEqual([
      '1',
      '12',
      '123',
      '1234',
      '12345',
      '123456',
      '1234567',
      '1234567.',
      '1234567.8',
      '1234567.89',
      '1234567.891',
    ]);
  });

  it('NUM-GROUP: a value the form already holds shows grouped', () => {
    render(<Amount initial="80000.5" />);
    expect(field()).toHaveValue('80,000.5');
  });

  it('NUM-CARET: typing in the middle keeps the caret after the typed digit', async () => {
    const user = userEvent.setup();
    render(<Amount initial="1000" />);
    await user.type(field(), '2', { initialSelectionStart: 1, initialSelectionEnd: 1 });
    expect(field()).toHaveValue('12,000');
    expect(field().selectionStart).toBe(2);
    await user.keyboard('3');
    expect(field()).toHaveValue('123,000');
    expect(plain()).toBe('123000');
  });

  it('NUM-CARET: deleting a thousands comma deletes the digit beside it', async () => {
    const user = userEvent.setup();
    render(<Amount initial="1234" />);
    // Backspace with the caret after the comma ("1,|234") takes the 1.
    await user.type(field(), '{Backspace}', { initialSelectionStart: 2, initialSelectionEnd: 2 });
    expect(field()).toHaveValue('234');
    expect(plain()).toBe('234');
    expect(field().selectionStart).toBe(0);
    cleanup();
    render(<Amount initial="1234" />);
    // Delete with the caret before the comma ("1|,234") takes the 2.
    await user.type(field(), '{Delete}', { initialSelectionStart: 1, initialSelectionEnd: 1 });
    expect(field()).toHaveValue('134');
    expect(field().selectionStart).toBe(1);
  });

  it('NUM-PASTE: a pasted number is read whichever marks it uses', async () => {
    const user = userEvent.setup();
    render(<Amount initial="7" />);
    const cases: [string, string, string][] = [
      ['1 234,56', '1,234.56', '1234.56'],
      ['1,234.56', '1,234.56', '1234.56'],
      ['1.234.567', '1,234,567', '1234567'],
      ['0,5', '0.5', '0.5'],
      // A lone comma before three digits groups thousands, as the field itself shows them.
      ['1,500', '1,500', '1500'],
      ['$ 1,250.00', '1,250.00', '1250.00'],
    ];
    for (const [text, shown, value] of cases) {
      await user.tripleClick(field());
      await user.paste(text);
      expect(field()).toHaveValue(shown);
      expect(plain()).toBe(value);
    }
  });

  it('NUM-PASTE: pasting what is not one number, or a minus, leaves the field as it was', async () => {
    const user = userEvent.setup();
    render(<Amount initial="5" />);
    // Selected whole and replaced: the pasted text starts with the same 5, but is not a number.
    for (const text of ['5 x 100', '2024-01-05', '-500']) {
      await user.tripleClick(field());
      await user.paste(text);
      expect(field()).toHaveValue('5');
    }
    expect(values).toEqual([]);
  });

  it('NUM-WHOLE: a text set all at once by a script or an autofill is read as one number', () => {
    render(<Amount initial="1" />);
    fireEvent.change(field(), { target: { value: '1,500' } });
    expect(field()).toHaveValue('1,500');
    expect(plain()).toBe('1500');
    fireEvent.change(field(), { target: { value: '10,000.5' } });
    expect(plain()).toBe('10000.5');
  });

  it('NUM-CARET: a thousands comma selected on its own and deleted leaves the number', async () => {
    const user = userEvent.setup();
    render(<Amount initial="1234" />);
    await user.type(field(), '{Backspace}', { initialSelectionStart: 1, initialSelectionEnd: 2 });
    expect(field()).toHaveValue('1,234');
    expect(values).toEqual([]);
  });

  it('NUM-POINT: on a Russian layout the keys of the marks (б, ю) write the point', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12ю5');
    expect(field()).toHaveValue('12.5');
  });

  it('NUM-IME: digits a keyboard composes show as composed, then join the number grouped', () => {
    render(<Amount initial="1" />);
    const input = field();
    input.focus();
    input.setSelectionRange(1, 1);
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: '123' }, isComposing: true });
    expect(input).toHaveValue('123');
    fireEvent.input(input, { target: { value: '1234' }, isComposing: true });
    expect(values).toEqual([]);
    fireEvent.compositionEnd(input);
    expect(input).toHaveValue('1,234');
    expect(plain()).toBe('1234');
  });

  it('NUM-GROUP: a plain decimal placeholder is grouped like a value, other text is kept', () => {
    render(
      <>
        <NumberInput aria-label="Value" value="" placeholder="42526.67" />
        <NumberInput aria-label="Dust" value="" placeholder="Off" />
      </>,
    );
    expect(screen.getByRole('textbox', { name: 'Value' })).toHaveAttribute(
      'placeholder',
      '42,526.67',
    );
    expect(screen.getByRole('textbox', { name: 'Dust' })).toHaveAttribute('placeholder', 'Off');
    expect(screen.getByRole('textbox', { name: 'Dust' })).toHaveAttribute('autocomplete', 'off');
  });

  it('NUM-UNDO: Ctrl+Z takes back the last typing, Ctrl+Shift+Z and Ctrl+Y bring it back', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '1500');
    await user.keyboard('{Backspace}{Backspace}');
    expect(field()).toHaveValue('15');
    // The run of deletions comes back as one step, then the run of typing goes as one.
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('1,500');
    expect(plain()).toBe('1500');
    expect(field().selectionStart).toBe(5);
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('');
    expect(plain()).toBe('');
    await user.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    expect(field()).toHaveValue('1,500');
    await user.keyboard('{Control>}y{/Control}');
    expect(field()).toHaveValue('15');
    expect(plain()).toBe('15');
    // Nothing more to bring back.
    await user.keyboard('{Control>}y{/Control}');
    expect(field()).toHaveValue('15');
  });

  it('NUM-UNDO: Cmd+Z undoes a paste on a Mac, and Cmd+Shift+Z with a Russian layout brings it back', async () => {
    const user = userEvent.setup();
    render(<Amount initial="7" />);
    await user.tripleClick(field());
    await user.paste('1 234,56');
    expect(field()).toHaveValue('1,234.56');
    await user.keyboard('{Meta>}z{/Meta}');
    expect(field()).toHaveValue('7');
    expect(plain()).toBe('7');
    // Cmd+Shift+Z with the Russian layout: the key is "Я", the physical key is still Z.
    fireEvent.keyDown(field(), { key: 'Я', code: 'KeyZ', metaKey: true, shiftKey: true });
    expect(field()).toHaveValue('1,234.56');
    expect(plain()).toBe('1234.56');
  });

  it('NUM-UNDO: a new edit after an undo drops what could be brought back', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    await user.keyboard('{Control>}z{/Control}');
    await user.type(field(), '9');
    await user.keyboard('{Control>}y{/Control}');
    expect(field()).toHaveValue('9');
    expect(values.at(-1)).toBe('9');
  });

  it('NUM-UNDO: Undo and Redo from the Edit menu work like the keys', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '2500');
    const menu = (inputType: string) =>
      new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });
    const undo = menu('historyUndo');
    fireEvent(field(), undo);
    expect(undo.defaultPrevented).toBe(true);
    expect(field()).toHaveValue('');
    fireEvent(field(), menu('historyRedo'));
    expect(field()).toHaveValue('2,500');
    expect(plain()).toBe('2500');
  });

  it('NUM-UNDO: a value the form sets is not undone into what was typed before it', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    await user.click(screen.getByRole('button', { name: 'Use 40' }));
    expect(field()).toHaveValue('40');
    await user.click(field());
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('40');
    expect(plain()).toBe('40');
  });

  it('NUM-UNDO: nor when the form then puts back the very value that was typed', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    await user.click(screen.getByRole('button', { name: 'Use 40' }));
    await user.click(screen.getByRole('button', { name: 'Use 12' }));
    await user.click(field());
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('12');
    expect(plain()).toBe('12');
  });

  it('NUM-UNDO: the letter Z undoes whatever key it sits on (German, French, Dvorak, BÉPO, Russian)', () => {
    render(<Amount initial="7" />);
    fireEvent.change(field(), { target: { value: '78' } });
    expect(field()).toHaveValue('78');
    // German: Z is where Y is on a US keyboard.
    fireEvent.keyDown(field(), { key: 'z', code: 'KeyY', ctrlKey: true });
    expect(field()).toHaveValue('7');
    fireEvent.keyDown(field(), { key: 'y', code: 'KeyZ', ctrlKey: true });
    expect(field()).toHaveValue('78');
    // French: Z is where W is.
    fireEvent.keyDown(field(), { key: 'z', code: 'KeyW', ctrlKey: true });
    expect(field()).toHaveValue('7');
    // Dvorak: Ctrl+F sits on the Y key and stays the browser's Find; its ; sits on Z.
    expect(fireEvent.keyDown(field(), { key: 'f', code: 'KeyY', ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(field(), { key: ';', code: 'KeyZ', ctrlKey: true })).toBe(true);
    // BÉPO: à sits on Z, a Latin letter that is not Z.
    expect(fireEvent.keyDown(field(), { key: 'à', code: 'KeyZ', ctrlKey: true })).toBe(true);
    expect(field()).toHaveValue('7');
    // Russian: Я sits on Z, and is Z.
    fireEvent.keyDown(field(), { key: 'я', code: 'KeyZ', ctrlKey: true, shiftKey: true });
    expect(field()).toHaveValue('78');
  });

  it('NUM-UNDO: typing over a selection is one step with what follows it', async () => {
    const user = userEvent.setup();
    render(<Amount initial="7" />);
    await user.tripleClick(field());
    await user.keyboard('89');
    expect(field()).toHaveValue('89');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('7');
  });

  it('NUM-UNDO: a caret that moved away and back still ends the typing run', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    await user.keyboard('{Home}{End}3');
    expect(field()).toHaveValue('123');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('12');
  });

  it('NUM-UNDO: a click that puts the caret where it was ends the typing run too', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    await user.click(field());
    await user.keyboard('4');
    expect(field()).toHaveValue('124');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('12');
  });

  it('NUM-UNDO: focus coming back to the field (a form pointing at it) ends the typing run', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    act(() => {
      field().blur();
      field().focus();
    });
    await user.keyboard('3');
    expect(field()).toHaveValue('123');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('12');
  });

  it('NUM-UNDO: a caret key the caller keeps for itself leaves the run whole', async () => {
    const user = userEvent.setup();
    render(
      <Amount
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp') event.preventDefault();
        }}
      />,
    );
    await user.type(field(), '12');
    await user.keyboard('{ArrowUp}3');
    expect(field()).toHaveValue('123');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('');
  });

  it('NUM-UNDO: the caller still hears its own pointer and focus events', async () => {
    const user = userEvent.setup();
    const pointer = vi.fn();
    const focus = vi.fn();
    render(<NumberInput aria-label="Amount" onPointerDown={pointer} onFocus={focus} />);
    await user.click(field());
    expect(pointer).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('NUM-UNDO: a paste, or typing after the caret moved, is a step of its own', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '12');
    await user.paste('3');
    expect(field()).toHaveValue('123');
    await user.keyboard('{Home}9');
    expect(field()).toHaveValue('9,123');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('123');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('12');
    await user.keyboard('{Control>}z{/Control}');
    expect(field()).toHaveValue('');
  });

  it('NUM-UNDO: AltGr, a composing keyboard and Cmd+Y are left alone, and the caller still hears them', () => {
    const own = vi.fn();
    render(<Amount initial="7" onKeyDown={own} />);
    fireEvent.change(field(), { target: { value: '78' } });
    const press = (init: KeyboardEventInit) => fireEvent.keyDown(field(), init);
    // fireEvent returns false when a listener cancelled the event.
    expect(press({ key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true })).toBe(true); // AltGr+Z
    expect(press({ key: 'z', code: 'KeyZ', ctrlKey: true, isComposing: true })).toBe(true);
    expect(press({ key: 'y', code: 'KeyY', metaKey: true })).toBe(true); // Cmd+Y: History
    expect(field()).toHaveValue('78');
    expect(own).toHaveBeenCalledTimes(3);
  });

  it('NUM-UNDO: a caller that handles Ctrl+Z itself keeps it', () => {
    render(<Amount initial="7" onKeyDown={(event) => event.preventDefault()} />);
    fireEvent.change(field(), { target: { value: '78' } });
    fireEvent.keyDown(field(), { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(field()).toHaveValue('78');
  });

  it('NUM-UNDO: on a Mac Ctrl+Y is left to the text field (it pastes what Ctrl+K cut)', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      render(<Amount initial="7" />);
      fireEvent.change(field(), { target: { value: '78' } });
      fireEvent.keyDown(field(), { key: 'z', code: 'KeyZ', metaKey: true });
      expect(field()).toHaveValue('7');
      expect(fireEvent.keyDown(field(), { key: 'y', code: 'KeyY', ctrlKey: true })).toBe(true);
      expect(field()).toHaveValue('7');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('NUM-UNDO: a browser that undoes by itself still goes through the field history', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '2500');
    await user.keyboard('{Backspace}');
    expect(field()).toHaveValue('250');
    const input = field();
    const setText = (text: string) =>
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    // A menu undo the browser would not let be cancelled: it says so, then puts back a text of its
    // own history, which no longer matches the field's.
    fireEvent(input, new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true }));
    setText('25');
    fireEvent(input, new InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(input).toHaveValue('2,500');
    expect(plain()).toBe('2500');
    // Chromium's execCommand sends no beforeinput at all.
    setText('2');
    fireEvent(input, new InputEvent('input', { inputType: 'historyRedo', bubbles: true }));
    expect(input).toHaveValue('250');
    expect(plain()).toBe('250');
    // Nothing more to bring back: the field keeps its text, not the browser's.
    setText('9');
    fireEvent(input, new InputEvent('input', { inputType: 'historyRedo', bubbles: true }));
    expect(input).toHaveValue('250');
    expect(plain()).toBe('250');
    // The browser's own undo left the very text the field shows: the field's undo still runs.
    fireEvent(input, new InputEvent('input', { inputType: 'historyUndo', bubbles: true }));
    expect(input).toHaveValue('2,500');
    expect(plain()).toBe('2500');
  });

  it('NUM-UNDO: Ctrl+A and Ctrl+C are left to the browser', async () => {
    render(<Amount initial="7" />);
    const copy = fireEvent.keyDown(field(), { key: 'c', code: 'KeyC', ctrlKey: true });
    const all = fireEvent.keyDown(field(), { key: 'a', code: 'KeyA', ctrlKey: true });
    // fireEvent returns false when a listener cancelled the event.
    expect(copy).toBe(true);
    expect(all).toBe(true);
    expect(field()).toHaveValue('7');
  });

  it('NUM-ONLY-NUMBER: letters and a minus are not typed into an amount', async () => {
    const user = userEvent.setup();
    render(<Amount />);
    await user.type(field(), '-1a2 b');
    expect(field()).toHaveValue('12');
    expect(values).toEqual(['1', '12']);
  });

  it('NUM-SIGN: a field for a rate that can fall takes a leading minus only', async () => {
    const user = userEvent.setup();
    render(<Amount signed />);
    await user.type(field(), '-0,5-');
    expect(field()).toHaveValue('-0.5');
    expect(plain()).toBe('-0.5');
  });

  it('NUM-FORM: a field the form reads on submit starts from its default, grouped', async () => {
    const user = userEvent.setup();
    render(
      <form aria-label="Lots">
        <NumberInput aria-label="Quantity" name="quantity" defaultValue="2500" />
      </form>,
    );
    const quantity = screen.getByRole('textbox', { name: 'Quantity' });
    expect(quantity).toHaveValue('2,500');
    await user.type(quantity, '0,5');
    expect(quantity).toHaveValue('25,000.5');
    const form = screen.getByRole('form', { name: 'Lots' }) as HTMLFormElement;
    expect(new FormData(form).get('quantity')).toBe('25,000.5');
  });
});
