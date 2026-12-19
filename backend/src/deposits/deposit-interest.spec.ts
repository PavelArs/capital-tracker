import { canonicalDecimalToAtoms } from '../accounting/money';
import {
  bankBalanceOf,
  type DepositMovement,
  type DepositTerms,
  depositBalances,
  firstImpossibleMovement,
  nextPayout,
  payoutDates,
  projectDeposit,
  takeOut,
} from './deposit-interest';

const terms = (change: Partial<DepositTerms> = {}): DepositTerms => ({
  startDate: '2026-01-01',
  endDate: '2026-04-01',
  payout: 'monthly',
  capitalized: false,
  dayBasis: 'actual-365',
  earlyClose: 'forfeits-interest',
  rates: [{ effectiveFrom: '2026-01-01', ratePercent: '12' }],
  ...change,
});
const topup = (date: string, amount: string): DepositMovement => ({
  date,
  kind: 'topup',
  amount,
});

describe('payoutDates', () => {
  it('lists monthly dates and the end date', () => {
    expect(payoutDates(terms(), '2026-12-31')).toEqual(['2026-02-01', '2026-03-01', '2026-04-01']);
  });

  it('keeps the day of the month, clamped to the last day of short months', () => {
    expect(payoutDates(terms({ startDate: '2026-01-31', endDate: null }), '2026-04-30')).toEqual([
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
  });

  it('lists quarterly dates and only the end date for at-end', () => {
    expect(
      payoutDates(terms({ payout: 'quarterly', endDate: '2026-12-01' }), '2026-12-31'),
    ).toEqual(['2026-04-01', '2026-07-01', '2026-10-01', '2026-12-01']);
    expect(payoutDates(terms({ payout: 'at-end' }), '2026-12-31')).toEqual(['2026-04-01']);
    expect(payoutDates(terms({ payout: 'at-end', endDate: null }), '2026-12-31')).toEqual([]);
  });

  it('stops at the asked day', () => {
    expect(payoutDates(terms(), '2026-02-15')).toEqual(['2026-02-01']);
  });

  it('lists every day after the start for daily interest, then the end date', () => {
    expect(payoutDates(terms({ payout: 'daily', endDate: '2026-01-04' }), '2026-12-31')).toEqual([
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
    ]);
    expect(payoutDates(terms({ payout: 'daily', endDate: null }), '2026-01-03')).toEqual([
      '2026-01-02',
      '2026-01-03',
    ]);
    expect(payoutDates(terms({ payout: 'daily' }), '2026-01-01')).toEqual([]);
  });
});

describe('projectDeposit', () => {
  it('accrues a single period at the end of the term (31 days of 12% on 100000)', () => {
    const result = projectDeposit(
      terms({ payout: 'at-end', endDate: '2026-02-01' }),
      [topup('2026-01-01', '100000')],
      '2026-02-01',
    );
    expect(result.periods).toEqual([
      { from: '2026-01-01', to: '2026-02-01', interest: '1019.18', treatment: 'payable' },
    ]);
    expect(result.principal).toBe('100000.00');
    expect(result.due).toBe('1019.18');
    expect(result.accrued).toBe('0.00');
    expect(result.balance).toBe('101019.18');
  });

  it('compares a capitalizing deposit with what the bank posted and a paying one with all it earned', () => {
    const capitalizing = terms({ capitalized: true });
    const own = projectDeposit(capitalizing, [topup('2026-01-01', '100000')], '2026-02-11');
    // 1 to 10 February earned and not yet added: the bank still shows the January balance.
    expect(own.principal).toBe('101019.18');
    expect(own.accrued).not.toBe('0.00');
    expect(own.posted).toBe('101019.18');
    expect(bankBalanceOf(capitalizing, own)).toBe('101019.18');

    const paying = terms();
    const payable = projectDeposit(paying, [topup('2026-01-01', '100000')], '2026-02-11');
    expect(payable.posted).toBe('101019.18');
    expect(bankBalanceOf(paying, payable)).toBe(payable.balance);
    expect(payable.balance).not.toBe(payable.posted);
  });

  it('does not earn the day it is asked about', () => {
    const result = projectDeposit(terms(), [topup('2026-01-01', '100000')], '2026-01-11');
    // Ten days: 1 to 10 January.
    expect(result.accrued).toBe('328.77');
    expect(result.periods).toEqual([]);
  });

  it('capitalizes monthly interest into the next month', () => {
    const result = projectDeposit(
      terms({ capitalized: true }),
      [topup('2026-01-01', '100000')],
      '2026-04-01',
    );
    expect(result.periods.map((period) => period.interest)).toEqual([
      '1019.18',
      '929.93',
      '1039.04',
    ]);
    expect(result.principal).toBe('102988.15');
    expect(result.balance).toBe('102988.15');
    expect(result.interestPosted).toBe('2988.15');
  });

  it('posts each day of daily interest and capitalizes it into the next day', () => {
    const result = projectDeposit(
      terms({ payout: 'daily', capitalized: true, endDate: null }),
      [topup('2026-01-01', '100000')],
      '2026-01-04',
    );
    // 100000, 100032.88 and 100065.77 at 12% over 365 days, each rounded to cents when posted.
    expect(result.periods.map((period) => period.interest)).toEqual(['32.88', '32.89', '32.90']);
    expect(result.principal).toBe('100098.67');
    expect(result.interestPosted).toBe('98.67');
    const paying = projectDeposit(
      terms({ payout: 'daily', capitalized: false, endDate: null }),
      [topup('2026-01-01', '100000')],
      '2026-01-04',
    );
    expect(paying.principal).toBe('100000.00');
    expect(paying.due).toBe('98.64');
  });

  it('leaves payable interest due until a payout takes it out', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-01', kind: 'interest-payout', amount: '1019.18' },
    ];
    const result = projectDeposit(terms(), movements, '2026-03-01');
    expect(result.interestPosted).toBe('1939.73');
    expect(result.interestPaidOut).toBe('1019.18');
    expect(result.due).toBe('920.55');
    expect(result.principal).toBe('100000.00');
  });

  it('accrues on a top-up from the day it is made', () => {
    const result = projectDeposit(
      terms({ payout: 'at-end', endDate: '2026-02-01' }),
      [topup('2026-01-01', '100000'), topup('2026-01-16', '50000')],
      '2026-02-01',
    );
    // 15 days on 100000 (493.15) plus 16 days on 150000 (789.04).
    expect(result.periods[0].interest).toBe('1282.19');
  });

  it('follows a change of rate', () => {
    const result = projectDeposit(
      terms({
        payout: 'at-end',
        endDate: '2026-02-01',
        rates: [
          { effectiveFrom: '2026-01-01', ratePercent: '12' },
          { effectiveFrom: '2026-01-16', ratePercent: '6' },
        ],
      }),
      [topup('2026-01-01', '100000')],
      '2026-02-01',
    );
    // 15 days at 12% (493.15) plus 16 days at 6% (263.01).
    expect(result.periods[0].interest).toBe('756.16');
  });

  it('counts 366 days in a leap year on actual-actual', () => {
    const leap = projectDeposit(
      terms({
        startDate: '2028-01-01',
        endDate: '2028-01-31',
        payout: 'at-end',
        dayBasis: 'actual-actual',
      }),
      [topup('2028-01-01', '100000')],
      '2028-01-31',
    );
    const plain = projectDeposit(
      terms({
        startDate: '2028-01-01',
        endDate: '2028-01-31',
        payout: 'at-end',
        dayBasis: 'actual-365',
      }),
      [topup('2028-01-01', '100000')],
      '2028-01-31',
    );
    expect(leap.periods[0].interest).toBe('983.61');
    expect(plain.periods[0].interest).toBe('986.30');
  });

  it('forfeits the interest not yet posted when the whole deposit is closed early', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-11', kind: 'withdrawal', amount: '100000' },
    ];
    const result = projectDeposit(terms(), movements, '2026-03-01');
    expect(result.closedOn).toBe('2026-02-11');
    expect(result.principal).toBe('0.00');
    expect(result.accrued).toBe('0.00');
    expect(result.interestForfeited).toBe('328.77');
    // The January interest was posted on 1 February and stays due.
    expect(result.due).toBe('1019.18');
  });

  it('keeps the interest when the rule says so', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-11', kind: 'withdrawal', amount: '100000' },
    ];
    const result = projectDeposit(terms({ earlyClose: 'keeps-interest' }), movements, '2026-03-01');
    expect(result.interestForfeited).toBe('0.00');
    // The 10 days since the 1 February posting become due when the deposit is closed.
    expect(result.accrued).toBe('0.00');
    expect(result.due).toBe('1347.95');
    expect(result.periods[result.periods.length - 1]).toEqual({
      from: '2026-02-01',
      to: '2026-02-11',
      interest: '328.77',
      treatment: 'payable',
    });
  });

  it('shows no empty period when the deposit is closed on a payout date', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-01', kind: 'withdrawal', amount: '100000' },
    ];
    const result = projectDeposit(terms({ earlyClose: 'keeps-interest' }), movements, '2026-03-01');
    expect(result.closedOn).toBe('2026-02-01');
    expect(result.periods.map((period) => [period.from, period.to])).toEqual([
      ['2026-01-01', '2026-02-01'],
    ]);
    expect(result.due).toBe('1019.18');
  });

  it('lets the owner record the payout of interest kept on an early closure', () => {
    const closing: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-11', kind: 'withdrawal', amount: '100000' },
    ];
    const early = terms({ earlyClose: 'keeps-interest' });
    const payout: DepositMovement = {
      date: '2026-02-12',
      kind: 'interest-payout',
      amount: '1347.95',
    };
    expect(firstImpossibleMovement(early, [...closing, payout])).toBe(-1);
    expect(projectDeposit(early, [...closing, payout], '2026-03-01').due).toBe('0.00');
  });

  it('keeps accruing after a partial withdrawal, on what is left', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-01-16', kind: 'withdrawal', amount: '50000' },
    ];
    const result = projectDeposit(
      terms({ payout: 'at-end', endDate: '2026-02-01' }),
      movements,
      '2026-02-01',
    );
    expect(result.closedOn).toBeNull();
    // 15 days on 100000 (493.15) plus 16 days on 50000 (263.01).
    expect(result.periods[0].interest).toBe('756.16');
    expect(result.principal).toBe('50000.00');
  });

  it('stops at the end date whatever the asked day', () => {
    const result = projectDeposit(
      terms({ payout: 'at-end', endDate: '2026-02-01' }),
      [topup('2026-01-01', '100000')],
      '2027-01-01',
    );
    expect(result.balance).toBe('101019.18');
  });
});

describe('interest paid out after the term or the closure', () => {
  const atEnd = terms({ payout: 'at-end', endDate: '2026-02-01' });

  it('takes a payout made after maturity off the interest due', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-03', kind: 'interest-payout', amount: '1019.18' },
    ];
    const result = projectDeposit(atEnd, movements, '2026-02-10');
    expect(result.due).toBe('0.00');
    expect(result.interestPaidOut).toBe('1019.18');
    expect(projectDeposit(atEnd, movements, '2026-02-02').due).toBe('1019.18');
    expect(firstImpossibleMovement(atEnd, movements)).toBe(-1);
  });

  it('takes a payout made after an early closure off the interest posted before it', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-11', kind: 'withdrawal', amount: '100000' },
      { date: '2026-02-15', kind: 'interest-payout', amount: '1019.18' },
    ];
    const result = projectDeposit(terms(), movements, '2026-03-01');
    expect(result.closedOn).toBe('2026-02-11');
    expect(result.due).toBe('0.00');
    expect(firstImpossibleMovement(terms(), movements)).toBe(-1);
  });

  it('refuses a payout larger than what is still due after an earlier one', () => {
    const movements: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-03', kind: 'interest-payout', amount: '1000' },
      { date: '2026-02-04', kind: 'interest-payout', amount: '100' },
    ];
    expect(firstImpossibleMovement(atEnd, movements)).toBe(2);
  });

  it('refuses a top-up on or after the end date but lets the money be taken out then', () => {
    const held: DepositMovement[] = [topup('2026-01-01', '100000')];
    expect(firstImpossibleMovement(atEnd, [...held, topup('2026-02-01', '10')])).toBe(1);
    expect(firstImpossibleMovement(atEnd, [...held, topup('2026-02-20', '10')])).toBe(1);
    expect(firstImpossibleMovement(atEnd, [...held, topup('2026-01-31', '10')])).toBe(-1);
    expect(
      firstImpossibleMovement(atEnd, [
        ...held,
        { date: '2026-02-01', kind: 'withdrawal', amount: '100000' },
      ]),
    ).toBe(-1);
    // DEP-CLOSE-AFTER-TERM: the money waits in the deposit after its term until it is taken out.
    expect(
      firstImpossibleMovement(atEnd, [
        ...held,
        { date: '2026-02-02', kind: 'withdrawal', amount: '100000' },
      ]),
    ).toBe(-1);
  });

  it('refuses money moved on the day the whole deposit was withdrawn', () => {
    const closing: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-01-20', kind: 'withdrawal', amount: '100000' },
    ];
    expect(firstImpossibleMovement(terms(), closing)).toBe(-1);
    expect(firstImpossibleMovement(terms(), [...closing, topup('2026-01-20', '500')])).toBe(2);
    expect(firstImpossibleMovement(terms(), [...closing, topup('2026-01-21', '500')])).toBe(2);
  });
});

describe('DEP-CLOSE-AFTER-TERM: the money waits in a deposit whose term ended', () => {
  const kept = terms({ payout: 'at-end', endDate: '2026-02-01', capitalized: true });
  const paying = terms({ payout: 'at-end', endDate: '2026-02-01' });
  const held: DepositMovement[] = [topup('2026-01-01', '100000')];
  const out = (date: string, amount: string): DepositMovement => ({
    date,
    kind: 'withdrawal',
    amount,
  });

  it('takes part of it out after the end date and earns nothing more on the rest', () => {
    const movements = [...held, out('2026-02-10', '50000')];
    expect(firstImpossibleMovement(kept, movements)).toBe(-1);
    expect(projectDeposit(kept, movements, '2026-02-09').balance).toBe('101019.18');
    const after = projectDeposit(kept, movements, '2026-03-01');
    expect(after.principal).toBe('51019.18');
    expect(after.balance).toBe('51019.18');
    expect(after.closedOn).toBeNull();
    expect(depositBalances(kept, movements, ['2026-02-09', '2026-03-01'])).toEqual(
      new Map([
        ['2026-02-09', canonicalDecimalToAtoms('101019.18')],
        ['2026-03-01', canonicalDecimalToAtoms('51019.18')],
      ]),
    );
  });

  it('closes on the day all of it is taken out, with nothing forfeited', () => {
    const movements = [...held, out('2026-02-10', '101019.18')];
    const result = projectDeposit(kept, movements, '2026-03-01');
    expect(result.closedOn).toBe('2026-02-10');
    expect(result.balance).toBe('0.00');
    expect(result.interestPosted).toBe('1019.18');
    expect(result.interestForfeited).toBe('0.00');
    expect(depositBalances(kept, movements, ['2026-03-01']).get('2026-03-01')).toBe(0n);
    expect(firstImpossibleMovement(kept, [...movements, out('2026-02-11', '1')])).toBe(2);
  });

  it('keeps the interest due of a paying deposit after its money is taken out', () => {
    const result = projectDeposit(paying, [...held, out('2026-02-10', '100000')], '2026-03-01');
    expect(result.closedOn).toBe('2026-02-10');
    expect(result.due).toBe('1019.18');
    expect(result.balance).toBe('1019.18');
  });

  it('refuses taking out more than it holds after the term', () => {
    expect(firstImpossibleMovement(kept, [...held, out('2026-02-10', '101019.19')])).toBe(1);
  });
});

describe('DEP-CLOSE: takeOut, the movements that take money out of a deposit on a day', () => {
  const kept = terms({ payout: 'at-end', endDate: '2026-02-01', capitalized: true });
  const paying = terms({ payout: 'at-end', endDate: '2026-02-01' });
  const held: DepositMovement[] = [topup('2026-01-01', '100000')];
  const out = (date: string, amount: string): DepositMovement => ({
    date,
    kind: 'withdrawal',
    amount,
  });
  const paid = (date: string, amount: string): DepositMovement => ({
    date,
    kind: 'interest-payout',
    amount,
  });

  it('takes everything out of a deposit whose term ended: its money, then the interest due', () => {
    expect(takeOut(paying, held, '2026-02-10', null)).toEqual([
      out('2026-02-10', '100000.00'),
      paid('2026-02-10', '1019.18'),
    ]);
    expect(takeOut(kept, held, '2026-02-10', null)).toEqual([out('2026-02-10', '101019.18')]);
  });

  it('closes a running deposit early under its own rule', () => {
    // January's interest was posted on 1 February; keeping it adds the 10 days since.
    expect(takeOut(terms({ earlyClose: 'keeps-interest' }), held, '2026-02-11', null)).toEqual([
      out('2026-02-11', '100000.00'),
      paid('2026-02-11', '1347.95'),
    ]);
    expect(takeOut(terms(), held, '2026-02-11', null)).toEqual([
      out('2026-02-11', '100000.00'),
      paid('2026-02-11', '1019.18'),
    ]);
  });

  it('takes an amount from the money first, then from the interest due', () => {
    expect(takeOut(paying, held, '2026-02-10', '100500')).toEqual([
      out('2026-02-10', '100000.00'),
      paid('2026-02-10', '500.00'),
    ]);
    expect(takeOut(paying, held, '2026-02-10', '30000')).toEqual([out('2026-02-10', '30000.00')]);
  });

  it('counts the movements recorded up to that day', () => {
    const payout = [...held, paid('2026-02-03', '1019.18')];
    expect(takeOut(paying, payout, '2026-02-10', null)).toEqual([out('2026-02-10', '100000.00')]);
    const emptied = [...payout, out('2026-02-10', '100000')];
    expect(takeOut(paying, emptied, '2026-02-20', null)).toEqual([]);
  });

  it('DEP-ACCOUNT moves no more than an account with missing interest is known to hold', () => {
    const floor = (capitalized: boolean) =>
      terms({
        kind: 'account',
        endDate: null,
        capitalized,
        earlyClose: 'keeps-interest',
        rates: [{ effectiveFrom: '2026-03-01', ratePercent: '12' }],
      });
    for (const capitalized of [true, false]) {
      expect(takeOut(floor(capitalized), held, '2026-02-10', '100000.01')).toBeNull();
      expect(takeOut(floor(capitalized), held, '2026-02-10', '100000')).toEqual([
        out('2026-02-10', '100000.00'),
      ]);
    }
  });

  it('gives nothing for more than is held', () => {
    expect(takeOut(paying, held, '2026-02-10', '101019.19')).toBeNull();
    expect(takeOut(paying, held, '2026-02-10', '101019.18')).toEqual([
      out('2026-02-10', '100000.00'),
      paid('2026-02-10', '1019.18'),
    ]);
  });
});

describe('firstImpossibleMovement of an account with missing interest', () => {
  it.each([
    [true, 'withdrawal', -1],
    [false, 'interest-payout', -1],
    [false, 'withdrawal', 1],
    [true, 'interest-payout', 1],
  ] as const)(
    'DEP-ACCOUNT-BOUNDS capitalized=%s %s validates its own balance',
    (capitalized, kind, expected) => {
      const account = terms({ kind: 'account', endDate: null, capitalized, rates: [] });
      expect(
        firstImpossibleMovement(account, [
          topup('2026-01-01', '1000'),
          { date: '2026-01-02', kind, amount: '1001' },
        ]),
      ).toBe(expected);
    },
  );

  const account = (rates: DepositTerms['rates']) =>
    terms({ kind: 'account', endDate: null, capitalized: true, rates });
  const held = [topup('2026-01-01', '1000')];
  const bigger: DepositMovement = { date: '2026-02-10', kind: 'withdrawal', amount: '1050' };

  it('DEP-ACCOUNT accepts a withdrawal above the money the app counts, as the interest is unknown', () => {
    expect(firstImpossibleMovement(account([]), [...held, bigger])).toBe(-1);
    // A rate from a later date still leaves the earlier days open.
    expect(
      firstImpossibleMovement(account([{ effectiveFrom: '2026-02-05', ratePercent: '6' }]), [
        ...held,
        bigger,
      ]),
    ).toBe(-1);
  });

  it('DEP-ACCOUNT still refuses it once a rate covers the whole time', () => {
    expect(
      firstImpossibleMovement(account([{ effectiveFrom: '2026-01-01', ratePercent: '6' }]), [
        ...held,
        bigger,
      ]),
    ).toBe(1);
  });
});

describe('nextPayout', () => {
  it('estimates the next posting from what is held now', () => {
    const next = nextPayout(terms(), [topup('2026-01-01', '100000')], '2026-02-10');
    expect(next).toEqual({ date: '2026-03-01', interest: '920.55', treatment: 'payable' });
  });

  it('finds the next quarterly date when a clamped one is followed by a longer quarter', () => {
    const quarterly = terms({
      startDate: '2026-01-31',
      endDate: null,
      payout: 'quarterly',
      capitalized: true,
    });
    expect(payoutDates(quarterly, '2026-12-31').slice(0, 2)).toEqual(['2026-04-30', '2026-07-31']);
    const next = nextPayout(quarterly, [topup('2026-01-31', '100000')], '2026-04-30');
    expect(next?.date).toBe('2026-07-31');
  });

  it('DEP-ACCOUNT is null while its period starts before the first known rate', () => {
    const held = [topup('2026-01-01', '100000')];
    // The next payout, March 1, closes the period that starts February 1: a first rate from
    // February 15 covers only part of it, one from February 1 all of it.
    expect(nextPayout(terms(), held, '2026-02-10', '2026-02-15')?.date).toBeUndefined();
    expect(nextPayout(terms(), held, '2026-02-10', '2026-02-01')?.date).toBe('2026-03-01');
  });

  it('is null once the term is over', () => {
    expect(nextPayout(terms(), [topup('2026-01-01', '100000')], '2026-04-01')).toBeNull();
  });
});

describe('depositBalances', () => {
  // A small deterministic generator, so a failure names the same case every run.
  let seed = 20261012;
  const random = (count: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % count;
  };
  const addDays = (date: string, days: number) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  it('reads the same balance as a replay to each date, for many deposits', () => {
    for (let round = 0; round < 60; round += 1) {
      const startDate = addDays('2025-01-01', random(400));
      const endDate = random(3) === 0 ? null : addDays(startDate, 20 + random(500));
      const payouts = ['daily', 'monthly', 'quarterly', 'at-end'] as const;
      const payout = payouts[endDate === null ? random(3) : random(4)];
      const deposit = terms({
        startDate,
        endDate,
        payout,
        capitalized: random(2) === 0,
        dayBasis: random(2) === 0 ? 'actual-365' : 'actual-actual',
        earlyClose: random(2) === 0 ? 'forfeits-interest' : 'keeps-interest',
        rates: [
          { effectiveFrom: startDate, ratePercent: `${3 + random(15)}.${random(100)}` },
          { effectiveFrom: addDays(startDate, 30 + random(200)), ratePercent: `${random(20)}` },
        ],
      });
      const movements: DepositMovement[] = [
        topup(startDate, `${10000 + random(90000)}.${random(100)}`),
      ];
      let day = 0;
      for (let step = random(6); step > 0; step -= 1) {
        day += 1 + random(120);
        const kind = (['topup', 'withdrawal', 'interest-payout'] as const)[random(3)];
        const amount = kind === 'withdrawal' && random(3) === 0 ? '999999' : `${1 + random(5000)}`;
        movements.push({ date: addDays(startDate, day), kind, amount });
      }
      const dates = Array.from({ length: 40 }, () => addDays(startDate, random(900) - 30));
      const balances = depositBalances(deposit, movements, dates);
      for (const date of dates) {
        const expected =
          date < startDate
            ? 0n
            : canonicalDecimalToAtoms(projectDeposit(deposit, movements, date).balance);
        expect([round, date, balances.get(date)]).toEqual([round, date, expected]);
      }
    }
  });

  it('is empty without dates', () => {
    expect(depositBalances(terms(), [], []).size).toBe(0);
  });
});

describe('DEP-ACCOUNT: an account that reaches zero stays open', () => {
  const account = terms({
    kind: 'account',
    endDate: null,
    payout: 'monthly',
    capitalized: true,
    earlyClose: 'keeps-interest',
  });
  const emptied: DepositMovement[] = [
    topup('2026-01-01', '1000.00'),
    { date: '2026-01-20', kind: 'withdrawal', amount: '1000.00' },
  ];

  it('is not closed by a withdrawal of everything, and takes a top-up afterwards', () => {
    expect(projectDeposit(account, emptied, '2026-02-10').closedOn).toBeNull();
    expect(firstImpossibleMovement(account, [...emptied, topup('2026-02-01', '50.00')])).toBe(-1);
    // A term deposit emptied the same way is closed and refuses the top-up, as before.
    const term = terms({ endDate: null });
    expect(projectDeposit(term, emptied, '2026-02-10').closedOn).toBe('2026-01-20');
    expect(firstImpossibleMovement(term, [...emptied, topup('2026-02-01', '50.00')])).toBe(2);
  });

  it('earns again on the money put back, in the balances as in the projection', () => {
    const back = [...emptied, topup('2026-02-01', '1000.00')];
    const projected = projectDeposit(account, back, '2026-03-01');
    expect(canonicalDecimalToAtoms(projected.balance)).toBeGreaterThan(
      canonicalDecimalToAtoms('1000.00'),
    );
    const balances = depositBalances(account, back, ['2026-03-01']);
    expect(balances.get('2026-03-01')).toBe(canonicalDecimalToAtoms(projected.balance));
  });
});

describe('DEP-ACCRUAL: closing a deposit and refusing a movement', () => {
  const closing: DepositMovement[] = [
    topup('2026-01-01', '100000'),
    { date: '2026-02-11', kind: 'withdrawal', amount: '100000' },
    { date: '2026-02-15', kind: 'interest-payout', amount: '5000' },
  ];
  const dates = ['2026-02-10', '2026-02-11', '2026-02-14', '2026-02-15', '2026-03-01'];

  it.each([
    ['forfeits-interest', ['101315.07', '1019.18', '1019.18', '0.00', '0.00']],
    ['keeps-interest', ['101315.07', '1347.95', '1347.95', '0.00', '0.00']],
  ] as const)(
    'reads the balances of an early closure that %s, paid out after it',
    (rule, expected) => {
      const deposit = terms({ earlyClose: rule });
      const balances = depositBalances(deposit, closing, dates);
      expect(dates.map((date) => projectDeposit(deposit, closing, date).balance)).toEqual(expected);
      expect(dates.map((date) => balances.get(date))).toEqual(
        expected.map((balance) => canonicalDecimalToAtoms(balance)),
      );
    },
  );

  it('forfeits nothing when everything is taken out on the end date', () => {
    const atEnd = terms({ payout: 'at-end', endDate: '2026-02-01' });
    const emptied: DepositMovement[] = [
      topup('2026-01-01', '100000'),
      { date: '2026-02-01', kind: 'withdrawal', amount: '100000' },
    ];
    const result = projectDeposit(atEnd, emptied, '2026-02-10');
    expect(result).toMatchObject({
      closedOn: '2026-02-01',
      principal: '0.00',
      due: '1019.18',
      balance: '1019.18',
      interestPosted: '1019.18',
      interestForfeited: '0.00',
    });
    expect(result.periods).toHaveLength(1);
    expect(depositBalances(atEnd, emptied, ['2026-02-01', '2026-02-10'])).toEqual(
      new Map([
        ['2026-02-01', canonicalDecimalToAtoms('1019.18')],
        ['2026-02-10', canonicalDecimalToAtoms('1019.18')],
      ]),
    );
  });

  it('refuses a movement before the start or out of date order', () => {
    expect(firstImpossibleMovement(terms(), [topup('2025-12-31', '10')])).toBe(0);
    expect(
      firstImpossibleMovement(terms(), [topup('2026-01-10', '10'), topup('2026-01-05', '10')]),
    ).toBe(1);
  });
});

describe('payoutDates for a schedule this build does not know', () => {
  it('gives only the end date, as for a deposit that pays at the end', () => {
    for (const payout of ['weekly', 'constructor']) {
      expect(
        payoutDates(terms({ payout: payout as DepositTerms['payout'] }), '2026-12-31'),
      ).toEqual(['2026-04-01']);
    }
  });
});
