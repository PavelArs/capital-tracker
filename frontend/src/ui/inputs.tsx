import {
  type ChangeEvent,
  type ComponentPropsWithRef,
  type CompositionEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  caretAt,
  editNumber,
  groupThousands,
  type NumberEdit,
  NumberHistory,
  plainCaret,
  type SelectionRange,
} from './number-text';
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

// On a Mac, Ctrl+Y in a text field pastes what Ctrl+K cut; redo there is Cmd+Shift+Z.
const onMac = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform);

// Keys that move the caret (with Shift, select): typing after one starts a new undo step.
const CARET_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

const setRef = <T,>(ref: Ref<T> | undefined, node: T | null) => {
  if (typeof ref === 'function') ref(node);
  else if (ref) ref.current = node;
};

/**
 * An amount (a text field with the decimal keypad and tabular figures, never type=number). A
 * comma or a point typed writes the decimal point, and the field puts a comma between thousands
 * as the owner types, keeping the caret beside the edit. Only digits, one point and, when
 * `signed`, a leading minus are taken; a pasted "1 234,56" reads as 1234.56, and pasted text that
 * is not one number leaves the field as it was. A plain decimal placeholder is grouped too.
 * Ctrl+Z (Cmd+Z) undoes, Ctrl+Shift+Z (Cmd+Shift+Z) or Ctrl+Y redoes, on any keyboard layout.
 */
export function NumberInput({
  ref,
  value,
  defaultValue = '',
  onValueChange,
  signed = false,
  size = 'md',
  className,
  placeholder,
  autoComplete = 'off',
  inputMode = 'decimal',
  onKeyDown,
  onPointerDown,
  onFocus,
  ...rest
}: NumberInputProps) {
  const [own, setOwn] = useState(defaultValue);
  // What a keyboard is composing (IME): shown as it is until the composition ends.
  const [draft, setDraft] = useState<string | null>(null);
  const plain = value ?? own;
  const shown = groupThousands(plain);
  // The selection just before an edit: the browser tells it only before it edits.
  const selection = useRef<SelectionRange | null>(null);
  const composing = useRef<(SelectionRange & { shown: string }) | null>(null);
  const [history] = useState(() => new NumberHistory());
  // Undo or redo for the listeners below, which outlive a render.
  const back = useRef<(field: HTMLInputElement, redo: boolean, undone?: boolean) => void>(() => {});
  const attach = useCallback(
    (node: HTMLInputElement) => {
      setRef(ref, node);
      const remember = (event: InputEvent) => {
        // Undo from the Edit or context menu, where the browser lets it be cancelled.
        if (event.inputType.startsWith('history') && event.cancelable) {
          event.preventDefault();
          back.current(node, event.inputType === 'historyRedo');
          return;
        }
        selection.current = { start: node.selectionStart ?? 0, end: node.selectionEnd ?? 0 };
      };
      // A browser that undid by itself (Chromium's execCommand sends no beforeinput). Heard here,
      // not in onChange, which React skips when the browser's text matches the field's.
      const undone = (event: Event) => {
        const { inputType } = event as InputEvent;
        if (inputType === 'historyUndo' || inputType === 'historyRedo') {
          back.current(node, inputType === 'historyRedo', true);
        }
      };
      node.addEventListener('beforeinput', remember);
      node.addEventListener('input', undone);
      return () => {
        node.removeEventListener('beforeinput', remember);
        node.removeEventListener('input', undone);
        setRef(ref, null);
      };
    },
    [ref],
  );
  // The field shows the edit at once, with the caret where it belongs; the render that follows
  // finds the same text and leaves the caret alone.
  const show = (field: HTMLInputElement, edit: NumberEdit) => {
    const text = groupThousands(edit.value);
    field.value = text;
    if (field.ownerDocument.activeElement === field) {
      const caret = caretAt(text, edit.caret);
      field.setSelectionRange(caret, caret);
    }
    if (edit.value === plain) return;
    if (value === undefined) setOwn(edit.value);
    onValueChange?.(edit.value);
  };
  // An edit the owner can take back: typing or deleting at a caret joins the run before it.
  const commit = (
    field: HTMLInputElement,
    edit: NumberEdit,
    before: SelectionRange | null,
    kind: 'type' | 'delete' | null,
  ) => {
    if (edit.value !== plain) {
      const caret = plainCaret(shown, before?.start ?? shown.length);
      history.record({ value: plain, caret }, edit, kind, before?.start !== before?.end);
    }
    show(field, edit);
  };
  // `undone`: the browser already put back a text of its own history, which no longer matches the
  // field's; the field's history decides instead, and with nothing to go back to the text stays.
  const travel = (field: HTMLInputElement, redo: boolean, undone = false) => {
    const at = undone ? selection.current?.start : field.selectionStart;
    const now = { value: plain, caret: plainCaret(shown, at ?? shown.length) };
    const step = redo ? history.redo(now) : history.undo(now);
    selection.current = null;
    if (step) show(field, step);
    else if (undone) show(field, now);
  };
  useLayoutEffect(() => {
    back.current = travel;
  });
  // A value the form set is not undone into what was typed before it.
  useLayoutEffect(() => history.seen(plain), [history, plain]);
  const key = (event: KeyboardEvent<HTMLInputElement>) => {
    onKeyDown?.(event);
    if (!event.defaultPrevented && CARET_KEYS.has(event.key)) history.cut();
    const { ctrlKey, metaKey, shiftKey, altKey } = event;
    if (
      event.defaultPrevented ||
      !(ctrlKey || metaKey) ||
      altKey ||
      event.nativeEvent.isComposing
    ) {
      return;
    }
    // The letter typed (Z sits elsewhere on German and French keyboards). Only for a letter of
    // another script, the physical key, so that Ctrl+Я on a Russian layout is Ctrl+Z; a mark or a
    // Latin letter on that key (Dvorak's ;, BÉPO's à) is not.
    const typed = event.key;
    const letter = /^[a-z]$/i.test(typed)
      ? `Key${typed.toUpperCase()}`
      : /^\p{L}$/u.test(typed) && !/\p{Script=Latin}/u.test(typed)
        ? event.code
        : '';
    const redo =
      letter === 'KeyZ'
        ? shiftKey
        : letter === 'KeyY' && ctrlKey && !metaKey && !shiftKey && !onMac();
    if (letter !== 'KeyZ' && !redo) return;
    event.preventDefault();
    travel(event.currentTarget, redo);
  };
  const change = (event: ChangeEvent<HTMLInputElement>) => {
    const field = event.currentTarget;
    const { inputType, isComposing } = event.nativeEvent as InputEvent;
    if (isComposing || composing.current) {
      setDraft(field.value);
      return;
    }
    // Heard by the listener in `attach`.
    if (inputType?.startsWith('history')) return;
    const before = selection.current;
    selection.current = null;
    const edit = editNumber(shown, field.value, field.selectionEnd ?? field.value.length, {
      signed,
      selection: before ?? undefined,
      // No input type: a script or an autofill set the whole text.
      whole: !inputType || inputType === 'insertReplacementText',
      forward: inputType?.endsWith('Forward') ?? false,
    });
    const kind =
      inputType === 'insertText' ? 'type' : inputType?.startsWith('delete') ? 'delete' : null;
    commit(field, edit, before, kind);
  };
  const startComposing = (event: CompositionEvent<HTMLInputElement>) => {
    const field = event.currentTarget;
    composing.current = {
      shown,
      start: field.selectionStart ?? shown.length,
      end: field.selectionEnd ?? shown.length,
    };
  };
  const endComposing = (event: CompositionEvent<HTMLInputElement>) => {
    const before = composing.current;
    composing.current = null;
    selection.current = null;
    setDraft(null);
    if (!before) return;
    const field = event.currentTarget;
    // The composed text replaced the selection it started from; the rest of the text is as it was.
    const caret = field.value.length - (before.shown.length - before.end);
    const edit = editNumber(before.shown, field.value, caret, { signed, selection: before });
    commit(field, edit, before, null);
  };
  return (
    <input
      {...rest}
      ref={attach}
      type="text"
      inputMode={inputMode}
      autoComplete={autoComplete}
      className={join('ui-input', size === 'sm' && 'ui-input--sm', 'ui-num', className)}
      placeholder={placeholder === undefined ? undefined : groupThousands(placeholder)}
      value={draft ?? shown}
      onChange={change}
      onKeyDown={key}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        // A click or a tap may put the caret anywhere: the typing after it is a new step.
        history.cut();
      }}
      onFocus={(event) => {
        onFocus?.(event);
        // So does focus coming back, from Tab or from a form pointing at the field.
        history.cut();
      }}
      onCompositionStart={startComposing}
      onCompositionEnd={endComposing}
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
