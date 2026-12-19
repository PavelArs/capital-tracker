import {
  type ChangeEvent,
  type ComponentPropsWithRef,
  type ReactNode,
  type Ref,
  useCallback,
  useRef,
  useState,
} from 'react';
import { caretAt, editNumber, groupThousands } from './number-text';
import './form.css';

const join = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(' ');

export type InputProps = Omit<ComponentPropsWithRef<'input'>, 'size'> & {
  /** Addresses, keys and codes. */
  mono?: boolean;
  /** md 40 px; sm 36 px for toolbars and filters. */
  size?: 'md' | 'sm';
};

/** A text input (prototype .input); invalid styling follows aria-invalid. Amounts: NumberInput. */
export function Input({ mono, size = 'md', className, ...rest }: InputProps) {
  return (
    <input
      className={join(
        'ui-input',
        size === 'sm' && 'ui-input--sm',
        mono && 'ui-input--mono',
        className,
      )}
      {...rest}
    />
  );
}

export type NumberInputProps = Omit<
  ComponentPropsWithRef<'input'>,
  'size' | 'type' | 'value' | 'defaultValue' | 'onChange'
> & {
  /** The plain decimal the form holds, "1234.5"; the field shows "1,234.5". */
  value?: string;
  /** For a form that reads the field on submit (FormData gets the shown text, commas and all). */
  defaultValue?: string;
  /** Called with the new plain decimal whenever the owner's edit changes it. */
  onValueChange?: (value: string) => void;
  /** Takes a minus in front, for a rate that can fall. */
  signed?: boolean;
  /** md 40 px; sm 36 px for toolbars and filters. */
  size?: 'md' | 'sm';
};

const setRef = <T,>(ref: Ref<T> | undefined, node: T | null) => {
  if (typeof ref === 'function') ref(node);
  else if (ref) ref.current = node;
};

/**
 * An amount (a text field with the decimal keypad and tabular figures, never type=number). A
 * comma or a point typed writes the decimal point, and the field puts a comma between thousands
 * as the owner types, keeping the caret beside the edit. Only digits, one point and, when
 * `signed`, a leading minus are taken; a pasted "1 234,56" reads as 1234.56.
 */
export function NumberInput({
  ref,
  value,
  defaultValue = '',
  onValueChange,
  signed = false,
  size = 'md',
  className,
  ...rest
}: NumberInputProps) {
  const [own, setOwn] = useState(defaultValue);
  const plain = value ?? own;
  const shown = groupThousands(plain);
  // Where the selection started before the edit: the browser says so only before it edits.
  const from = useRef<number | null>(null);
  const attach = useCallback(
    (node: HTMLInputElement) => {
      setRef(ref, node);
      const remember = () => {
        from.current = node.selectionStart;
      };
      node.addEventListener('beforeinput', remember);
      return () => {
        node.removeEventListener('beforeinput', remember);
        setRef(ref, null);
      };
    },
    [ref],
  );
  const change = (event: ChangeEvent<HTMLInputElement>) => {
    const field = event.currentTarget;
    const { inputType } = event.nativeEvent as InputEvent;
    const edit = editNumber(shown, field.value, field.selectionEnd ?? field.value.length, {
      signed,
      from: from.current ?? undefined,
      forward: inputType?.endsWith('Forward') ?? false,
    });
    from.current = null;
    // The field shows the edit at once, with the caret where it belongs; the render that follows
    // finds the same text and leaves the caret alone.
    const text = groupThousands(edit.value);
    field.value = text;
    const caret = caretAt(text, edit.caret);
    field.setSelectionRange(caret, caret);
    if (edit.value === plain) return;
    if (value === undefined) setOwn(edit.value);
    onValueChange?.(edit.value);
  };
  return (
    <input
      ref={attach}
      type="text"
      inputMode="decimal"
      className={join('ui-input', size === 'sm' && 'ui-input--sm', 'ui-num', className)}
      value={shown}
      onChange={change}
      {...rest}
    />
  );
}

export type SelectProps = Omit<ComponentPropsWithRef<'select'>, 'size'> & { size?: 'md' | 'sm' };

/** A native select with the drawn chevron. */
export function Select({ size = 'md', className, ...rest }: SelectProps) {
  return (
    <select className={join('ui-input', size === 'sm' && 'ui-input--sm', className)} {...rest} />
  );
}

/** A multi-line text field (comments, notes). */
export function Textarea({ className, ...rest }: ComponentPropsWithRef<'textarea'>) {
  return <textarea className={join('ui-input', 'ui-textarea', className)} {...rest} />;
}

/**
 * An input with its unit at the right end: a currency, %, "USD per 1 BTC". `wide` leaves room
 * for a longer unit. The unit is part of what the field reads, so it is not hidden.
 */
export function Affix({
  suffix,
  wide = false,
  children,
}: {
  suffix: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <span className={join('ui-affix', wide && 'ui-affix--wide')}>
      {children}
      <span className="ui-affix__suffix">{suffix}</span>
    </span>
  );
}
