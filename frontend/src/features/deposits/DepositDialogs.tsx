import {
  type DayBasis,
  type Deposit,
  type DepositCurrency,
  type DepositDetail,
  type DepositKind,
  type DepositPreview,
  type DepositTerms,
  depositsApi,
  type EarlyClose,
  type MovementKind,
  type NewDeposit,
  type PayoutSchedule,
} from '@api/deposits.api';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { Banner } from '@/ui/Banner';
import { Chip, ChipGroup } from '@/ui/Chip';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Field, type FieldControl } from '@/ui/Field';
import { FormDialog, hasProblems, type Problems, useShownProblem } from '@/ui/FormDialog';
import { Affix, Input, NumberInput, Select } from '@/ui/inputs';
import { SegmentedControl } from '@/ui/SegmentedControl';
import { Toggle } from '@/ui/Toggle';
import { sumDecimals } from '@/utils/decimal';
import { requestFailure } from '@/utils/request-failure';
import { useAttempt } from '../accounting/feedback';
import { Icon } from '../shell/icons';
import { dateText, earlyCloseText, money, movementText, today } from './deposit-format';
import './deposits.css';

const MONEY = /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/;
/** The longest term the server accepts, in years. */
const MAX_TERM_YEARS = 30;
const RATE = /^(0|[1-9]\d{0,2})(\.\d{1,4})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// What is wrong with a field, said under it; null when nothing is.
const amountProblem = (value: string, what: string, zero = false) =>
  !value.trim()
    ? `Enter ${what}`
    : !MONEY.test(value.trim()) || (!zero && Number(value) === 0)
      ? `A number with up to 12 digits and two decimals${zero ? '' : ', above 0'}`
      : null;
const rateProblem = (value: string) =>
  !value.trim()
    ? 'Enter the rate'
    : RATE.test(value.trim())
      ? null
      : 'Percent a year, up to four decimals';
/** An account's rate is optional; a term deposit needs one. */
const accountRateProblem = (value: string) => (value.trim() ? rateProblem(value) : null);
const dateProblem = (value: string) =>
  DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ? null : 'Pick a date';

/** The server's own words for a refusal it explained, else a general line. */
const failure = (
  error: unknown,
  unreachable = 'Could not reach the server. It may have been saved; saving it again is safe.',
) =>
  requestFailure(error, {
    unreachable,
    status: {
      400: 'Check the fields and try again.',
      404: 'This deposit no longer exists. Reload the page.',
      409: (message) => message ?? 'Could not save. Try again.',
      422: (message) => message ?? 'Could not save. Try again.',
    },
    fallback: 'Could not save. Try again.',
  });

/**
 * A labelled field of these forms. `name` is its key among the form's problems: once the owner
 * tried to save, its problem is said under it, in place of the hint.
 */
function FormField({
  label,
  hint,
  name,
  children,
}: {
  label: string;
  hint?: string;
  name?: string;
  children: (control: FieldControl) => ReactNode;
}) {
  const problem = useShownProblem(name);
  return (
    <Field label={label} hint={hint} error={problem}>
      {children}
    </Field>
  );
}

function Text({
  label,
  name,
  value,
  onChange,
  hint,
  numeric,
  maxLength,
  placeholder,
  suffix,
  children,
}: {
  label: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  numeric?: boolean;
  maxLength?: number;
  placeholder?: string;
  /** A unit shown inside the field's end, such as the currency or %. */
  suffix?: string;
  /** Shown under the field, such as choices that fill it in. */
  children?: ReactNode;
}) {
  return (
    <FormField label={label} hint={hint} name={name}>
      {(control) => {
        const input = numeric ? (
          <NumberInput
            {...control}
            value={value}
            autoComplete="off"
            placeholder={placeholder}
            onValueChange={onChange}
          />
        ) : (
          <Input
            {...control}
            value={value}
            autoComplete="off"
            maxLength={maxLength}
            placeholder={placeholder}
            onChange={(event) => onChange(event.target.value)}
          />
        );
        return (
          <>
            {suffix ? <Affix suffix={suffix}>{input}</Affix> : input}
            {children}
          </>
        );
      }}
    </FormField>
  );
}

function DateField({
  label,
  name,
  value,
  onChange,
  hint,
}: {
  label: string;
  name?: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) {
  return (
    <FormField label={label} hint={hint} name={name}>
      {(control) => (
        <Input
          {...control}
          type="date"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </FormField>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
  hint?: string;
}) {
  return (
    <FormField label={label} hint={hint}>
      {(control) => (
        <Select {...control} value={value} onChange={(event) => onChange(event.target.value as T)}>
          {options.map(([key, text]) => (
            <option key={key} value={key}>
              {text}
            </option>
          ))}
        </Select>
      )}
    </FormField>
  );
}

// Quarterly is not offered any more; a deposit made with it keeps working.
const payoutOptions: readonly (readonly [PayoutSchedule, string])[] = [
  ['daily', 'Every day'],
  ['monthly', 'Every month'],
  ['at-end', 'At the end of the term'],
];

/** An account has no term, so it pays out as it earns: no end-of-term schedule. */
const accountPayoutOptions = payoutOptions.filter(([schedule]) => schedule !== 'at-end');

const currencies: readonly DepositCurrency[] = ['RUB', 'USD', 'EUR'];
const earlyCloseOptions = (['forfeits-interest', 'keeps-interest'] as const).map(
  (rule) => [rule, earlyCloseText[rule]] as const,
);
/** What a deposit is called when the owner leaves the name empty. */
const DEFAULT_NAME = 'Deposit';
const DEFAULT_ACCOUNT_NAME = 'Account';
const kindOptions: readonly (readonly [DepositKind, string])[] = [
  ['term-deposit', 'Term deposit'],
  ['account', 'Savings or current account'],
];
/** How long the entries stay still before the figures are asked for: typing asks once. */
const PREVIEW_DELAY_MS = 400;

/**
 * DEP-PREVIEW: what the server computes for these terms, asked once they are all valid and have
 * stayed still a moment. Only the answer for the terms as they are now is returned: a changed
 * entry, a refusal or no answer yet gives null, never a zero.
 */
function usePreview(terms: DepositTerms | null): DepositPreview | null {
  const key = terms && JSON.stringify(terms);
  const [answer, setAnswer] = useState<{ key: string; figures: DepositPreview } | null>(null);
  useEffect(() => {
    if (key === null) return;
    // A newer entry or a closed dialog stops the request still on its way.
    const asked = new AbortController();
    const timer = setTimeout(() => {
      depositsApi.preview(JSON.parse(key) as DepositTerms, asked.signal).then(
        (figures) => {
          if (!asked.signal.aborted) setAnswer({ key, figures });
        },
        () => undefined,
      );
    }, PREVIEW_DELAY_MS);
    return () => {
      asked.abort();
      clearTimeout(timer);
    };
  }, [key]);
  return answer !== null && answer.key === key ? answer.figures : null;
}

/** "At this rate, at the end of the term, on Dec 1, 2026: ₽105,030.14, of which … interest. …" */
function previewText(preview: DepositPreview, currency: DepositCurrency): string | null {
  const { atMaturity: end, firstPayout: first } = preview;
  const parts = [
    end &&
      `At this rate, at the end of the term, on ${dateText(end.date)}: ${money(end.balance, currency)}, of which ${money(end.interest, currency)} interest.`,
    first &&
      `The first interest, ${money(first.interest, currency)}, ${
        first.treatment === 'capitalized' ? 'is added on' : 'comes on'
      } ${dateText(first.date)}.`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : null;
}

type DepositForm = Omit<DepositTerms, 'endDate' | 'ratePercent'> & {
  endDate: string;
  rate: string;
};

/** The terms sent: an account has no term, so the terms that only a term has are not sent for it. */
function termsOf(form: DepositForm): DepositTerms {
  const isAccount = form.kind === 'account';
  return {
    kind: form.kind,
    name: form.name.trim() || (isAccount ? DEFAULT_ACCOUNT_NAME : DEFAULT_NAME),
    bank: form.bank.trim(),
    currency: form.currency,
    startDate: form.startDate,
    endDate: isAccount ? null : form.endDate || null,
    payout: isAccount && form.payout === 'at-end' ? 'monthly' : form.payout,
    capitalized: form.capitalized,
    dayBasis: form.dayBasis,
    earlyClose: isAccount ? 'keeps-interest' : form.earlyClose,
    ratePercent: isAccount && !form.rate.trim() ? null : form.rate.trim(),
    amount: form.amount.trim(),
  };
}

/** What is wrong with a term deposit's end date, or that interest at the end needs one. */
function endDateProblem(endDate: string, startDate: string, payout: PayoutSchedule): string | null {
  if (!endDate)
    return payout === 'at-end' ? 'Interest at the end of the term needs an end date' : null;
  const problem = dateProblem(endDate);
  if (problem) return problem;
  if (endDate <= startDate) return 'Must be after the opening date';
  return endDate > `${Number(startDate.slice(0, 4)) + MAX_TERM_YEARS}${startDate.slice(4)}`
    ? `A term is at most ${MAX_TERM_YEARS} years`
    : null;
}

/**
 * What can leave a deposit today: its money and the interest posted and still due, without the
 * interest earned since the last posting, which closing early may lose.
 */
function movable(deposit: Deposit): string {
  const [whole, cents = ''] = sumDecimals([deposit.principal, deposit.due ?? '0']).split('.');
  // Written to the cent, as the bank and the amount field write it.
  return `${whole}.${cents.padEnd(2, '0')}`;
}

/** "Savings A, ₽103,024": a deposit the money can come from, with what can leave it. */
const sourceText = (deposit: Deposit) =>
  `${deposit.name}, ${money(movable(deposit), deposit.currency)}`;

/** Where the amount comes from, and what taking all of a running term deposit does to it. */
function sourceHint(source: Deposit | undefined): string {
  if (!source) return 'Pick a deposit if the money comes from one, so it is not counted twice.';
  const moved = `The amount leaves ${source.name} on the opening day, so it is not counted twice.`;
  return source.status === 'active' && source.kind !== 'account'
    ? `${moved} Taking all of it closes it early: it ${earlyCloseText[source.earlyClose].toLowerCase()}.`
    : moved;
}

/**
 * DEP-TERMS: a deposit is entered once; the app computes the rest. DEP-MOVE: its opening amount
 * can come from another deposit, which the same request takes it out of on the opening day.
 */
export function AddDepositDialog({
  banks = [],
  sources = [],
  from,
  onClose,
  onSaved,
}: {
  /** The banks of the deposits already entered, offered as one-tap choices. */
  banks?: readonly string[];
  /** The deposits still open, which the money can come from. */
  sources?: readonly Deposit[];
  /** The deposit whose money is moved: its bank, currency and, once its term ended, all it holds. */
  from?: Deposit;
  onClose: () => void;
  onSaved: (deposit: DepositDetail) => void;
}) {
  const id = useId();
  const [kind, setKind] = useState<DepositKind>('term-deposit');
  const [name, setName] = useState('');
  const [bank, setBank] = useState(from?.bank ?? '');
  const [currency, setCurrency] = useState<DepositCurrency>(from?.currency ?? 'RUB');
  const [amount, setAmount] = useState(from && from.status !== 'active' ? movable(from) : '');
  const [fromId, setFromId] = useState(from?.id ?? '');
  const offered = [...(from ? [from] : []), ...sources.filter((source) => source.id !== from?.id)];
  // Money moves only between deposits in one currency, from one that still holds some.
  const choices = offered.filter(
    (source) => source.currency === currency && /[1-9]/.test(source.balance),
  );
  const source = choices.find((choice) => choice.id === fromId);
  const [rate, setRate] = useState('');
  const [startDate, setStartDate] = useState(today());
  const [endDate, setEndDate] = useState('');
  const [payout, setPayout] = useState<PayoutSchedule>('monthly');
  // Most deposits add the interest to themselves; the owner turns it off for one that pays out.
  const [capitalized, setCapitalized] = useState(true);
  const [dayBasis, setDayBasis] = useState<DayBasis>('actual-365');
  const [earlyClose, setEarlyClose] = useState<EarlyClose>('forfeits-interest');
  const attempt = useAttempt();
  const knownBanks = [...new Set(banks)];
  const isAccount = kind === 'account';
  const entries = termsOf({
    kind,
    name,
    bank,
    currency,
    startDate,
    endDate,
    payout,
    capitalized,
    dayBasis,
    earlyClose,
    rate,
    amount,
  });

  const problems = (): Problems => ({
    bank: bank.trim() ? null : 'Enter the bank',
    amount: amountProblem(amount, 'the amount put in'),
    rate: isAccount ? accountRateProblem(rate) : rateProblem(rate),
    startDate: dateProblem(startDate),
    endDate: isAccount ? null : endDateProblem(endDate, startDate, payout),
  });
  // An account with no rate has no interest to preview: nothing is shown for it rather than zero.
  const preview = usePreview(
    hasProblems(problems()) || entries.ratePercent === null ? null : entries,
  );
  const figures = preview && previewText(preview, currency);

  return (
    <FormDialog
      title={isAccount ? 'Add savings or current account' : 'Add bank deposit'}
      note={
        isAccount
          ? 'Enter the account once. The app counts the interest on its balance; you only record top-ups and withdrawals.'
          : 'Enter the terms once. The app counts the interest and what the deposit is worth; you only record top-ups and payouts.'
      }
      submit="Add deposit"
      problems={problems}
      failure={failure}
      size="wide"
      onClose={onClose}
      onSubmit={async () => {
        const sent = source ? { ...entries, fromDepositId: source.id } : entries;
        const body: NewDeposit = { requestId: attempt(sent), ...sent };
        onSaved(await depositsApi.create(body));
      }}
    >
      <div className="ui-field-row">
        <Text
          label="Bank"
          name="bank"
          value={bank}
          onChange={setBank}
          maxLength={120}
          placeholder="Bank name"
        >
          {knownBanks.length > 0 && (
            <ChipGroup label="Banks already entered">
              {knownBanks.map((known) => (
                <Chip key={known} pressed={bank.trim() === known} onClick={() => setBank(known)}>
                  {known}
                </Chip>
              ))}
            </ChipGroup>
          )}
        </Text>
        <Text
          label="Name (optional)"
          value={name}
          onChange={setName}
          maxLength={120}
          placeholder={isAccount ? DEFAULT_ACCOUNT_NAME : DEFAULT_NAME}
        />
      </div>
      <div className="ui-field">
        <span id={`${id}-kind`} className="ui-field__label">
          Kind
        </span>
        <SegmentedControl
          name={`${id}-kind`}
          labelledBy={`${id}-kind`}
          options={kindOptions}
          value={kind}
          onChange={(next) => {
            setKind(next);
            if (next === 'account')
              setPayout((current) => (current === 'at-end' ? 'monthly' : current));
          }}
        />
      </div>
      <div className="ui-field">
        <span id={`${id}-currency`} className="ui-field__label">
          Currency
        </span>
        <SegmentedControl
          name={`${id}-currency`}
          labelledBy={`${id}-currency`}
          options={currencies}
          value={currency}
          onChange={setCurrency}
          disabled={source !== undefined}
        />
      </div>
      {choices.length > 0 && (
        <Choice
          label="Money from"
          value={source?.id ?? ''}
          options={[
            ['', 'New money, from outside the app'],
            ...choices.map((choice) => [choice.id, sourceText(choice)] as const),
          ]}
          onChange={setFromId}
          hint={sourceHint(source)}
        />
      )}
      <div className="ui-field-row">
        <Text
          label="Amount put in"
          name="amount"
          value={amount}
          onChange={setAmount}
          numeric
          placeholder="0"
          suffix={currency}
        />
        <Text
          label={isAccount ? 'Rate, % a year (optional)' : 'Rate, % a year'}
          name="rate"
          value={rate}
          onChange={setRate}
          numeric
          placeholder={isAccount ? '' : '16'}
          suffix="%"
          hint={
            isAccount
              ? 'The rate from the opening date. Leave it blank if unknown. Add later changes with the date each took effect.'
              : 'The rate from the opening date. Add later changes with the date each took effect.'
          }
        />
      </div>
      <div className="ui-field-row">
        <DateField label="Opened on" name="startDate" value={startDate} onChange={setStartDate} />
        {!isAccount && (
          <DateField
            label="Ends on (optional)"
            name="endDate"
            value={endDate}
            onChange={setEndDate}
            hint="Leave empty for a deposit with no term."
          />
        )}
      </div>
      <div className="ui-field-row">
        <Choice
          label="Interest comes"
          value={payout}
          options={isAccount ? accountPayoutOptions : payoutOptions}
          onChange={setPayout}
        />
        <div className="deposit-toggle">
          <Toggle checked={capitalized} onChange={setCapitalized}>
            {isAccount ? 'Interest is added to the balance' : 'Interest is added to the deposit'}
          </Toggle>
        </div>
      </div>
      {figures && <Banner tone="info">{figures}</Banner>}
      <details className="ui-more">
        <summary>
          <Icon name="chevron" />
          More options
        </summary>
        <div>
          <div className="ui-field-row">
            {!isAccount && (
              <Choice
                label="If closed early"
                value={earlyClose}
                options={earlyCloseOptions}
                onChange={setEarlyClose}
              />
            )}
            <Choice
              label="Days in a year"
              value={dayBasis}
              options={[
                ['actual-365', 'Always 365'],
                ['actual-actual', '366 in a leap year'],
              ]}
              onChange={setDayBasis}
              hint="How the bank divides the annual rate by days."
            />
          </div>
        </div>
      </details>
    </FormDialog>
  );
}

const movementOptions: readonly (readonly [MovementKind, string])[] = (
  ['topup', 'withdrawal', 'interest-payout'] as const
).map((kind) => [kind, movementText[kind]] as const);

/** DEP-MOVEMENT: money in, money out, interest taken out. */
export function MovementDialog({
  id,
  currency,
  depositKind = 'term-deposit',
  initial = 'topup',
  onClose,
  onSaved,
}: {
  id: string;
  currency: DepositCurrency;
  depositKind?: DepositKind;
  initial?: MovementKind;
  onClose: () => void;
  onSaved: (deposit: DepositDetail) => void;
}) {
  const [kind, setKind] = useState<MovementKind>(initial);
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState('');
  const [comment, setComment] = useState('');
  const attempt = useAttempt();
  const isAccount = depositKind === 'account';
  const hints: Record<MovementKind, string> = {
    topup: isAccount ? 'Money you put into the account.' : 'Money you put into the deposit.',
    withdrawal: isAccount
      ? 'Money you took out of the account. The account stays open when it reaches zero.'
      : 'Money you took out of the deposit. Taking all of it closes the deposit.',
    'interest-payout': isAccount
      ? 'Interest the bank paid to your account. It does not change the account balance.'
      : 'Interest the bank paid to your account. It does not change the deposit.',
  };
  return (
    <FormDialog
      title="Record a movement"
      note={hints[kind]}
      submit="Record"
      problems={() => ({ date: dateProblem(date), amount: amountProblem(amount, 'the amount') })}
      failure={failure}
      onClose={onClose}
      onSubmit={async () => {
        const entries = {
          date,
          kind,
          amount: amount.trim(),
          ...(comment.trim() ? { comment: comment.trim() } : {}),
        };
        onSaved(await depositsApi.addMovement(id, { requestId: attempt(entries), ...entries }));
      }}
    >
      <Choice label="What happened" value={kind} options={movementOptions} onChange={setKind} />
      <div className="ui-field-row">
        <DateField label="Date" name="date" value={date} onChange={setDate} />
        <Text
          label={`Amount, ${currency}`}
          name="amount"
          value={amount}
          onChange={setAmount}
          numeric
          placeholder="0.00"
        />
      </div>
      <Text label="Note (optional)" value={comment} onChange={setComment} maxLength={200} />
    </FormDialog>
  );
}

/** DEP-CHECK: the balance the bank's app shows, kept to compare with the computed one. */
export function CheckDialog({
  id,
  currency,
  capitalized,
  onClose,
  onSaved,
}: {
  id: string;
  currency: DepositCurrency;
  capitalized: boolean;
  onClose: () => void;
  /** With the day of the check, so the page can say what it found. */
  onSaved: (deposit: DepositDetail, checkedOn: string) => void;
}) {
  const [date, setDate] = useState(today());
  const [balance, setBalance] = useState('');
  const attempt = useAttempt();
  return (
    <FormDialog
      title="Check against the bank"
      note={`Open the deposit in the bank's app and enter the balance it shows. ${
        capitalized
          ? 'The app compares it with what the bank has added, without the interest earned since the last interest date.'
          : 'The app compares it with the deposit and all the interest earned so far.'
      }`}
      submit="Save check"
      problems={() => ({
        date: dateProblem(date),
        balance: amountProblem(balance, 'the balance the bank shows', true),
      })}
      failure={failure}
      onClose={onClose}
      onSubmit={async () => {
        const entries = { checkedOn: date, bankBalance: balance.trim() };
        onSaved(
          await depositsApi.addCheck(id, { requestId: attempt(entries), ...entries }),
          entries.checkedOn,
        );
      }}
    >
      <div className="ui-field-row">
        <DateField label="Date" name="date" value={date} onChange={setDate} />
        <Text
          label={`Balance in the bank, ${currency}`}
          name="balance"
          value={balance}
          onChange={setBalance}
          numeric
          placeholder="0.00"
        />
      </div>
    </FormDialog>
  );
}

/**
 * DEP-CLOSE: everything left in a term deposit is taken out on a day, in one request, so it is
 * kept as closed history and counts nothing. A deposit whose term ended closes on its end date
 * unless another day is chosen.
 */
export function CloseDepositDialog({
  deposit,
  onClose,
  onSaved,
}: {
  deposit: DepositDetail;
  onClose: () => void;
  onSaved: (deposit: DepositDetail) => void;
}) {
  const [date, setDate] = useState(() => closingDay(deposit));
  const attempt = useAttempt();
  // After the term, or once the money is out, what is left no longer changes, so it is said; before
  // the end date the early-close rule decides the interest.
  const settled =
    deposit.status === 'closed' || (deposit.endDate !== null && date >= deposit.endDate);
  const what = settled
    ? `Takes out everything left in it that day: ${money(deposit.balance, deposit.currency)}.`
    : `Takes out everything left in it that day. Closed before its end date, it ${earlyCloseText[
        deposit.earlyClose
      ].toLowerCase()}.`;
  return (
    <FormDialog
      title="Close the deposit"
      note={`${what} The deposit stays in Banks under Closed, with its history, and no longer counts.`}
      submit="Close deposit"
      problems={() => ({ date: dateProblem(date) })}
      failure={failure}
      onClose={onClose}
      onSubmit={async () => {
        const entries = { date };
        onSaved(await depositsApi.close(deposit.id, { requestId: attempt(entries), ...entries }));
      }}
    >
      <DateField label="Closed on" name="date" value={date} onChange={setDate} />
    </FormDialog>
  );
}

/**
 * The day a close is dated by default: the end of the term, or the last movement after it, since
 * nothing can be taken out before what was recorded; today for a deposit still running, and for
 * one emptied early whose end date is still ahead, since a close cannot be dated in the future.
 */
function closingDay(deposit: DepositDetail): string {
  const now = today();
  // ISO dates sort as text: the earliest of the end date and today, then the latest of all.
  const from =
    deposit.status === 'active' || deposit.endDate === null
      ? now
      : ([deposit.endDate, now].sort()[0] ?? now);
  return [from, ...deposit.movements.map((movement) => movement.date)].sort().at(-1) ?? from;
}

/** DEP-RATE: the bank changed the rate during the term. */
export function RateDialog({
  id,
  onClose,
  onSaved,
}: {
  id: string;
  onClose: () => void;
  onSaved: (deposit: DepositDetail) => void;
}) {
  const [date, setDate] = useState(today());
  const [rate, setRate] = useState('');
  return (
    <FormDialog
      title="Change the rate"
      note="From this date on interest is counted at the new rate. Earlier days keep the rate they had."
      submit="Change rate"
      problems={() => ({ from: dateProblem(date), rate: rateProblem(rate) })}
      failure={failure}
      onClose={onClose}
      onSubmit={async () =>
        onSaved(await depositsApi.addRate(id, { effectiveFrom: date, ratePercent: rate.trim() }))
      }
    >
      <div className="ui-field-row">
        <DateField label="From" name="from" value={date} onChange={setDate} />
        <Text label="New rate, % a year" name="rate" value={rate} onChange={setRate} numeric />
      </div>
    </FormDialog>
  );
}

/** Deleting forgets the deposit and everything entered for it; nothing else changes. */
export function DeleteDepositDialog({
  id,
  name,
  onClose,
  onDeleted,
}: {
  id: string;
  name: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  return (
    <ConfirmDialog
      title="Delete this deposit?"
      confirmLabel="Delete deposit"
      busyLabel="Deleting…"
      failure={(error) =>
        failure(
          error,
          'Could not reach the server. It may have been deleted; reload the page to check.',
        )
      }
      onClose={onClose}
      onConfirm={async () => {
        await depositsApi.remove(id);
        onDeleted();
      }}
    >
      {name} and the movements, rates and checks entered for it are removed; this cannot be undone.
      Other assets and operations are not affected.
    </ConfirmDialog>
  );
}
