import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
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
function Amount({ initial = '', signed = false }: { initial?: string; signed?: boolean }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <NumberInput
        aria-label="Amount"
        value={value}
        signed={signed}
        onValueChange={(next) => {
          values.push(next);
          setValue(next);
        }}
      />
      <output aria-label="Plain value">{value}</output>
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
