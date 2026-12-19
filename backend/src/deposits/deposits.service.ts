import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { lockAccountingOwner } from '../accounting/accounting-lock';
import { canonicalDecimalToAtoms } from '../accounting/money';
import { refuseRetiredCommand } from '../accounting/retired-command';
import { type AccountingCurrency, FxConverter, moscowDate } from '../fx-rates/fx-conversion';
import { readFxRates } from '../fx-rates/fx-rates.service';
import { readEffectiveChanges, readPersonalRate } from '../inflation/inflation.service';
import { buildSeries } from '../inflation/inflation-math';
import { recordDepositEvent } from './deposit-events';
import {
  parseAsOfDate,
  parseCheck,
  parseClose,
  parseDeposit,
  parseDepositPreview,
  parseMovement,
  parseRateChange,
  parseUuid,
  type RateInput,
} from './deposit-input';
import {
  bankBalanceOf,
  centsText,
  type DepositCurrency,
  type DepositMovement,
  type DepositTerms,
  depositBalances,
  firstImpossibleMovement,
  nextPayout,
  payoutSchedules,
  previewDeposit,
  projectDeposit,
  takeOut,
} from './deposit-interest';
import {
  chartDates,
  depositChart,
  depositReal,
  type InflationReadings,
  inflationReadings,
  inTodaysMoney,
  periodsAfterInflation,
} from './deposit-real';
import {
  interestMissing as accountInterestMissing,
  loadDeposits,
  movementsOf,
  noRateInForceOn,
  type Stored,
  termsOf,
} from './deposit-store';

const accountingCurrencies: readonly AccountingCurrency[] = ['USD', 'EUR', 'RUB'];

/**
 * DEP-ACCRUAL, DEP-CHECK: bank deposits the owner entered once. What a deposit has earned and
 * what it is worth are computed from its terms and movements on every read.
 */
@Injectable()
export class DepositsService {
  constructor(private readonly source: DataSource) {}

  async list(ownerId: string, rawAsOf: unknown) {
    const owner = parseUuid(ownerId);
    const asOf = parseAsOfDate(rawAsOf);
    return this.read(async (manager) => {
      const today = moscowDate(new Date());
      if (asOf !== undefined && asOf > latestSnapshot(today))
        throw new UnprocessableEntityException('The date is too far in the future');
      const date = asOf ?? today;
      const all = await loadDeposits(manager, owner);
      const converters = await this.converters(manager);
      // A deposit that has not started by the asked day is not part of that day's picture.
      const started = all.filter((stored) => stored.deposit.startDate <= date);
      const readings = await this.inflation(manager, owner, started);
      const items = started.map((stored) =>
        this.view(stored, date, converters, readings.get(stored.deposit.currency)),
      );
      // A closed deposit still counts while interest posted before the closure is unpaid.
      const open = items.filter(
        (item) => item.status !== 'closed' || canonicalDecimalToAtoms(item.balance) > 0n,
      );
      return {
        asOf: date,
        items,
        // A zero floor can still leave unknown interest payable.
        interestMissingCount: open.filter((item) => item.interestMissing).length,
        totals: Object.fromEntries(
          accountingCurrencies.map((currency) => {
            const values = open.map((item) => item.values[currency]);
            return [
              currency,
              values.some((value) => value === null)
                ? null
                : centsText(
                    values.reduce((sum, value) => sum + canonicalDecimalToAtoms(value ?? '0'), 0n),
                  ),
            ];
          }),
        ),
      };
    });
  }

  async get(ownerId: string, id: string, rawAsOf: unknown) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    const asOf = parseAsOfDate(rawAsOf);
    return this.read(async (manager) => {
      const [stored] = await loadDeposits(manager, owner, depositId);
      if (!stored) throw new NotFoundException('Deposit not found');
      const date = asOf ?? moscowDate(new Date());
      if (date > latestSnapshot(moscowDate(new Date())))
        throw new UnprocessableEntityException('The date is too far in the future');
      if (stored.deposit.startDate > date)
        throw new NotFoundException('The deposit had not started on that date');
      const readings = await this.inflation(manager, owner, [stored]);
      return this.detail(
        stored,
        date,
        await this.converters(manager),
        readings.get(stored.deposit.currency),
      );
    });
  }

  async create(ownerId: string, raw: unknown) {
    const owner = parseUuid(ownerId);
    // A stored quarterly schedule is read as a retry of an earlier request only (below).
    const { requestId, fromDepositId, ...input } = parseDeposit(raw, payoutSchedules);
    // A term deposit's payload is what it was before kinds, so a retry of an earlier request matches.
    const { kind: _kind, ...terms } = input;
    const entered = input.kind === 'account' ? input : terms;
    const payload = JSON.stringify(fromDepositId ? { ...entered, fromDepositId } : entered);
    if (input.startDate > moscowDate(new Date()))
      throw new UnprocessableEntityException('Start date is in the future');
    const id = await this.source.transaction(async (manager) => {
      await lockAccountingOwner(manager, owner);
      await refuseRetiredCommand(manager, owner, 'deposit', requestId);
      const created: { id: string }[] = await manager.query(
        `INSERT INTO bank_deposits (id, "ownerId", "requestId", "canonicalPayload", name, bank, currency,
           "startDate", "endDate", payout, capitalized, "dayBasis", "earlyClose", kind)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT ("ownerId", "requestId") DO NOTHING
         RETURNING id`,
        [
          randomUUID(),
          owner,
          requestId,
          payload,
          input.name,
          input.bank,
          input.currency,
          input.startDate,
          input.endDate,
          input.payout,
          input.capitalized,
          input.dayBasis,
          input.earlyClose,
          input.kind,
        ],
      );
      if (created.length === 0) {
        // The same request again, e.g. a retry after a lost answer: the deposit it made.
        const [earlier]: { id: string; canonicalPayload: string }[] = await manager.query(
          'SELECT id, "canonicalPayload" FROM bank_deposits WHERE "ownerId"=$1 AND "requestId"=$2',
          [owner, requestId],
        );
        if (earlier.canonicalPayload !== payload)
          throw new ConflictException('This request was already used for a different deposit');
        return earlier.id;
      }
      // Quarterly is no longer offered: it is accepted only as the retry of a deposit made before.
      if (input.payout === 'quarterly') throw new BadRequestException('Invalid deposit input');
      const depositId = created[0].id;
      // DEP-MOVE: the deposit the money comes from; a refusal undoes the new one with the rest.
      const from = fromDepositId
        ? await this.moveSource(manager, owner, fromDepositId, input)
        : null;
      // An account entered without a rate has no rate: it earns nothing, and its figures show 0.
      if (input.ratePercent !== null)
        await manager.query(
          'INSERT INTO bank_deposit_rates ("ownerId", "depositId", "effectiveFrom", "ratePercent") VALUES ($1,$2,$3,$4)',
          [owner, depositId, input.startDate, input.ratePercent],
        );
      const opening = from ? `Moved from ${from.stored.deposit.name}` : null;
      await manager.query(
        `INSERT INTO bank_deposit_movements (id, "ownerId", "depositId", "requestId", "canonicalPayload",
           "occurredOn", kind, amount, comment, "position")
         VALUES ($1,$2,$3,$4,'opening',$5,'topup',$6,$7,1)`,
        [randomUUID(), owner, depositId, randomUUID(), input.startDate, input.amount, opening],
      );
      await recordDepositEvent(manager, owner, depositId, 'opened', {
        occurredOn: input.startDate,
        amount: input.amount,
        ratePercent: input.ratePercent,
        comment: opening,
      });
      // The same amount leaves the old deposit that day, so the money is counted once.
      if (from)
        await this.recordMovements(
          manager,
          owner,
          from.stored.deposit.id,
          from.legs,
          payload,
          randomUUID(),
          `Moved to ${input.name}`,
        );
      return depositId;
    });
    return this.get(owner, id, undefined);
  }

  /**
   * DEP-PREVIEW: what the deposit being entered would earn, from the same terms and the same
   * interest code as a saved one. Nothing is read or written.
   */
  preview(ownerId: string, raw: unknown) {
    parseUuid(ownerId);
    const input = parseDepositPreview(raw);
    if (input.startDate > moscowDate(new Date()))
      throw new UnprocessableEntityException('Start date is in the future');
    // A new deposit has one rate from its start, as adding it stores.
    const terms: DepositTerms = {
      startDate: input.startDate,
      endDate: input.endDate,
      payout: input.payout,
      capitalized: input.capitalized,
      dayBasis: input.dayBasis,
      earlyClose: input.earlyClose,
      rates:
        input.ratePercent === null
          ? []
          : [{ effectiveFrom: input.startDate, ratePercent: input.ratePercent }],
    };
    return previewDeposit(terms, input.amount);
  }

  async addMovement(ownerId: string, id: string, raw: unknown) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    const { requestId, ...input } = parseMovement(raw);
    const payload = JSON.stringify({ depositId, ...input });
    if (input.date > moscowDate(new Date()))
      throw new UnprocessableEntityException('Date is in the future');
    await this.source.transaction(async (manager) => {
      const stored = await this.locked(manager, owner, depositId);
      await refuseRetiredCommand(manager, owner, 'deposit-movement', requestId);
      const [earlier]: { canonicalPayload: string }[] = await manager.query(
        'SELECT "canonicalPayload" FROM bank_deposit_movements WHERE "ownerId"=$1 AND "requestId"=$2',
        [owner, requestId],
      );
      if (earlier) {
        // The same request again, e.g. a retry after a lost answer: already recorded.
        if (earlier.canonicalPayload !== payload)
          throw new ConflictException('This request was already used for a different movement');
        return;
      }
      // A movement goes after the ones already recorded for its day, as the database orders them.
      const next = stableByDate([
        ...movementsOf(stored),
        { date: input.date, kind: input.kind, amount: input.amount },
      ]);
      if (firstImpossibleMovement(termsOf(stored), next) !== -1)
        throw new UnprocessableEntityException('The deposit could not have had this movement');
      await this.recordMovements(
        manager,
        owner,
        depositId,
        [{ date: input.date, kind: input.kind, amount: input.amount }],
        payload,
        requestId,
        input.comment,
      );
    });
    return this.get(owner, depositId, undefined);
  }

  async removeMovement(ownerId: string, id: string, movementId: string) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    const moveId = parseUuid(movementId);
    await this.source.transaction(async (manager) => {
      const stored = await this.locked(manager, owner, depositId);
      const index = stored.movements.findIndex((row) => row.id === moveId);
      if (index === -1) throw new NotFoundException('Movement not found');
      const remaining = movementsOf(stored).filter((_, position) => position !== index);
      if (
        index === 0 &&
        stored.movements[0].occurredOn === stored.deposit.startDate &&
        stored.movements[0].kind === 'topup'
      )
        throw new UnprocessableEntityException(
          'The first deposit cannot be removed; delete the deposit instead',
        );
      if (firstImpossibleMovement(termsOf(stored), remaining) !== -1)
        throw new ConflictException('A later movement depends on this one');
      await manager.query(
        `INSERT INTO retired_commands ("ownerId", scope, "requestId")
         SELECT "ownerId", 'deposit-movement', "requestId" FROM bank_deposit_movements
         WHERE "ownerId"=$1 AND id=$2 ON CONFLICT DO NOTHING`,
        [owner, moveId],
      );
      await manager.query('DELETE FROM bank_deposit_movements WHERE "ownerId"=$1 AND id=$2', [
        owner,
        moveId,
      ]);
      const gone = stored.movements[index];
      await recordDepositEvent(manager, owner, depositId, 'movement-removed', {
        occurredOn: gone.occurredOn,
        movementKind: gone.kind,
        amount: gone.amount,
        comment: gone.comment,
      });
    });
    return this.get(owner, depositId, undefined);
  }

  async addRate(ownerId: string, id: string, raw: unknown) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    const input = parseRateChange(raw);
    await this.source.transaction(async (manager) => {
      const stored = await this.locked(manager, owner, depositId);
      assertRateChange(stored, input);
      // A retry of the same rate (a lost answer) writes nothing, so it adds no History event.
      const changed: unknown[] = await manager.query(
        `INSERT INTO bank_deposit_rates ("ownerId", "depositId", "effectiveFrom", "ratePercent")
         VALUES ($1,$2,$3,$4)
         ON CONFLICT ("depositId", "effectiveFrom") DO UPDATE SET "ratePercent" = EXCLUDED."ratePercent"
           WHERE bank_deposit_rates."ratePercent" <> EXCLUDED."ratePercent"
         RETURNING 1`,
        [owner, depositId, input.effectiveFrom, input.ratePercent],
      );
      if (changed.length > 0)
        await recordDepositEvent(manager, owner, depositId, 'rate-added', {
          occurredOn: input.effectiveFrom,
          ratePercent: input.ratePercent,
        });
    });
    return this.get(owner, depositId, undefined);
  }

  async addCheck(ownerId: string, id: string, raw: unknown) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    const { requestId, ...input } = parseCheck(raw);
    const payload = JSON.stringify({ depositId, ...input });
    if (input.checkedOn > moscowDate(new Date()))
      throw new UnprocessableEntityException('Date is in the future');
    await this.source.transaction(async (manager) => {
      const stored = await this.locked(manager, owner, depositId);
      await refuseRetiredCommand(manager, owner, 'deposit-check', requestId);
      if (input.checkedOn < stored.deposit.startDate)
        throw new UnprocessableEntityException('The date is before the deposit started');
      const [earlier]: { canonicalPayload: string }[] = await manager.query(
        'SELECT "canonicalPayload" FROM bank_deposit_checks WHERE "ownerId"=$1 AND "requestId"=$2',
        [owner, requestId],
      );
      if (earlier) {
        // The same request again, e.g. a retry after a lost answer: already recorded.
        if (earlier.canonicalPayload !== payload)
          throw new ConflictException('This request was already used for a different check');
        return;
      }
      await manager.query(
        `INSERT INTO bank_deposit_checks (id, "ownerId", "depositId", "requestId", "canonicalPayload",
           "checkedOn", "bankBalance", "position")
         VALUES ($1,$2,$3,$4,$5,$6,$7,
           (SELECT coalesce(max("position"), 0) + 1 FROM bank_deposit_checks WHERE "depositId"=$3))`,
        [randomUUID(), owner, depositId, requestId, payload, input.checkedOn, input.bankBalance],
      );
      await recordDepositEvent(manager, owner, depositId, 'check-added', {
        occurredOn: input.checkedOn,
        bankBalance: input.bankBalance,
      });
    });
    return this.get(owner, depositId, undefined);
  }

  /**
   * DEP-CLOSE: one command takes everything left in a term deposit out on a day, the money and
   * then the interest still due, so it is closed and kept as history that counts nothing. Its
   * request id is the first movement's, so a retry finds what it recorded.
   */
  async close(ownerId: string, id: string, raw: unknown) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    const { requestId, date } = parseClose(raw);
    const payload = JSON.stringify({ depositId, close: date });
    if (date > moscowDate(new Date()))
      throw new UnprocessableEntityException('Date is in the future');
    await this.source.transaction(async (manager) => {
      const stored = await this.locked(manager, owner, depositId);
      await refuseRetiredCommand(manager, owner, 'deposit-movement', requestId);
      const [earlier]: { canonicalPayload: string }[] = await manager.query(
        'SELECT "canonicalPayload" FROM bank_deposit_movements WHERE "ownerId"=$1 AND "requestId"=$2',
        [owner, requestId],
      );
      if (earlier) {
        // The same request again, e.g. a retry after a lost answer: already recorded.
        if (earlier.canonicalPayload !== payload)
          throw new ConflictException('This request was already used for a different movement');
        return;
      }
      if (stored.deposit.kind === 'account')
        throw new UnprocessableEntityException(
          'An account stays open; record a withdrawal to take its money out',
        );
      if (date < stored.deposit.startDate)
        throw new UnprocessableEntityException('The date is before the deposit started');
      const terms = termsOf(stored);
      const movements = movementsOf(stored);
      const legs = takeOut(terms, movements, date, null) ?? [];
      if (legs.length === 0) throw new ConflictException('Nothing is left in the deposit');
      if (firstImpossibleMovement(terms, withMovements(movements, legs)) !== -1)
        throw new ConflictException('A later movement depends on the money in the deposit');
      await this.recordMovements(manager, owner, depositId, legs, payload, requestId, null);
    });
    return this.get(owner, depositId, undefined);
  }

  async remove(ownerId: string, id: string) {
    const owner = parseUuid(ownerId);
    const depositId = parseUuid(id);
    await this.source.transaction(async (manager) => {
      await this.locked(manager, owner, depositId);
      await manager.query(
        `INSERT INTO retired_commands ("ownerId", scope, "requestId")
         SELECT "ownerId", 'deposit', "requestId" FROM bank_deposits WHERE "ownerId"=$1 AND id=$2
         UNION ALL
         SELECT "ownerId", 'deposit-movement', "requestId" FROM bank_deposit_movements WHERE "ownerId"=$1 AND "depositId"=$2
         UNION ALL
         SELECT "ownerId", 'deposit-check', "requestId" FROM bank_deposit_checks WHERE "ownerId"=$1 AND "depositId"=$2
         ON CONFLICT DO NOTHING`,
        [owner, depositId],
      );
      await recordDepositEvent(manager, owner, depositId, 'deleted');
      await manager.query('DELETE FROM bank_deposits WHERE "ownerId"=$1 AND id=$2', [
        owner,
        depositId,
      ]);
    });
    return { id: depositId, deleted: true };
  }

  /**
   * DEP-MOVE: the deposit a new one takes its opening amount from, locked, and the movements that
   * take that amount out of it on the new deposit's opening day. Refused unless it is the
   * owner's, in the same currency, and held that much then with every later movement still possible.
   */
  private async moveSource(
    manager: EntityManager,
    owner: string,
    fromId: string,
    input: { currency: DepositCurrency; startDate: string; amount: string },
  ) {
    const stored = await this.locked(manager, owner, fromId);
    if (stored.deposit.currency !== input.currency)
      throw new UnprocessableEntityException('Money moves only between deposits in one currency');
    if (input.startDate < stored.deposit.startDate)
      throw new UnprocessableEntityException(
        'The deposit the money comes from had not started on that day',
      );
    const terms = termsOf(stored);
    const movements = movementsOf(stored);
    const legs = takeOut(terms, movements, input.startDate, input.amount);
    if (legs === null || firstImpossibleMovement(terms, withMovements(movements, legs)) !== -1)
      throw new UnprocessableEntityException(
        'The deposit the money comes from did not hold that much on that day',
      );
    return { stored, legs };
  }

  /**
   * Records movements of one deposit after those already recorded, each with its History event.
   * The first carries the command's request id; the others get their own, as an opening does.
   */
  private async recordMovements(
    manager: EntityManager,
    owner: string,
    depositId: string,
    movements: readonly DepositMovement[],
    payload: string,
    requestId: string,
    comment: string | null,
  ) {
    for (const [index, movement] of movements.entries()) {
      await manager.query(
        `INSERT INTO bank_deposit_movements (id, "ownerId", "depositId", "requestId", "canonicalPayload",
           "occurredOn", kind, amount, comment, "position")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
           (SELECT coalesce(max("position"), 0) + 1 FROM bank_deposit_movements WHERE "depositId"=$3))`,
        [
          randomUUID(),
          owner,
          depositId,
          index === 0 ? requestId : randomUUID(),
          payload,
          movement.date,
          movement.kind,
          movement.amount,
          comment,
        ],
      );
      await recordDepositEvent(manager, owner, depositId, 'movement-added', {
        occurredOn: movement.date,
        movementKind: movement.kind,
        amount: movement.amount,
        comment,
      });
    }
  }

  private async converters(manager: EntityManager) {
    const rates = await readFxRates(manager);
    return new Map(
      accountingCurrencies.map((currency) => [currency, new FxConverter(rates, currency)]),
    );
  }

  /** How inflation reads for each currency the deposits are in: the official and the own rate. */
  private async inflation(manager: EntityManager, owner: string, deposits: readonly Stored[]) {
    const readings = new Map<DepositCurrency, InflationReadings>();
    for (const { deposit } of deposits) {
      if (readings.has(deposit.currency)) continue;
      const { changes } = await readEffectiveChanges(manager, owner, deposit.currency);
      readings.set(
        deposit.currency,
        inflationReadings(
          buildSeries(changes),
          await readPersonalRate(manager, owner, deposit.currency),
        ),
      );
    }
    return readings;
  }

  private read<T>(action: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.source.transaction('REPEATABLE READ', async (manager) => {
      await manager.query('SET TRANSACTION READ ONLY');
      return action(manager);
    });
  }

  private async locked(manager: EntityManager, owner: string, id: string): Promise<Stored> {
    await lockAccountingOwner(manager, owner);
    const found: { id: string }[] = await manager.query(
      'SELECT id FROM bank_deposits WHERE "ownerId"=$1 AND id=$2 FOR UPDATE',
      [owner, id],
    );
    if (found.length === 0) throw new NotFoundException('Deposit not found');
    return (await loadDeposits(manager, owner, id))[0];
  }

  /** The balance stated in each accounting currency at the Bank of Russia rate of that day. */
  private values(
    amount: string,
    currency: DepositCurrency,
    date: string,
    converters: Map<AccountingCurrency, FxConverter>,
  ) {
    const atoms = canonicalDecimalToAtoms(amount);
    return Object.fromEntries(
      accountingCurrencies.map((target) => {
        // Null without a fresh rate: a stopped rate collection never states a weeks-old value.
        const converted = converters.get(target)?.convert(atoms, currency, date) ?? null;
        return [target, converted === null ? null : centsText(converted)];
      }),
    ) as Record<AccountingCurrency, string | null>;
  }

  private view(
    stored: Stored,
    asOf: string,
    converters: Map<AccountingCurrency, FxConverter>,
    readings: InflationReadings | undefined,
  ) {
    const terms = termsOf(stored);
    const movements = movementsOf(stored);
    const now = projectDeposit(terms, movements, asOf);
    const ended = terms.endDate !== null && terms.endDate <= asOf;
    const status = depositStatus(now.closedOn, ended);
    // A snapshot forecasts from what was known on that day, not from movements saved since.
    const known = movements.filter((movement) => movement.date <= asOf);
    const knownTerms = {
      ...terms,
      rates: terms.rates.filter((rate) => rate.effectiveFrom <= asOf),
    };
    const maturity =
      terms.endDate !== null && now.closedOn === null
        ? projectDeposit(knownTerms, known, terms.endDate)
        : null;
    // Only checks made by the asked day: a later one says nothing about this day.
    const last = [...stored.checks].reverse().find((check) => check.checkedOn <= asOf);
    const lastCheck = last ? this.checkOf(stored, terms, last) : null;
    const ratePercent = statedRatePercent(stored, terms, asOf);
    const { interestMissing, noRate, incompleteInterest, incompleteAccrual } = interestGaps(
      stored,
      terms,
      now,
      asOf,
    );
    const afterInflation = (reading: InflationReadings['official'] | undefined) =>
      reading && !noRate
        ? depositReal(
            {
              balance: now.balance,
              active: status === 'active',
              ratePercent,
              terms,
              movements: known,
              asOf,
              interestMissing,
            },
            reading,
          )
        : null;
    return {
      id: stored.deposit.id,
      kind: stored.deposit.kind,
      name: stored.deposit.name,
      bank: stored.deposit.bank,
      currency: stored.deposit.currency,
      startDate: terms.startDate,
      endDate: terms.endDate,
      payout: terms.payout,
      capitalized: terms.capitalized,
      dayBasis: terms.dayBasis,
      earlyClose: terms.earlyClose,
      ratePercent,
      status,
      closedOn: now.closedOn,
      principal: now.principal,
      interestMissing,
      accrued: incompleteAccrual ? null : now.accrued,
      due: interestMissing || noRate ? null : now.due,
      balance: now.balance,
      // Everything the deposit has earned, posted or not, less what was forfeited.
      interestEarned:
        interestMissing || noRate
          ? null
          : centsText(
              canonicalDecimalToAtoms(now.interestPosted) + canonicalDecimalToAtoms(now.accrued),
            ),
      real: {
        official: afterInflation(readings?.official),
        personal: afterInflation(readings?.personal),
      },
      values: this.values(now.balance, stored.deposit.currency, asOf, converters),
      nextPayout:
        status === 'active' && !incompleteInterest
          ? nextPayout(knownTerms, known, asOf, interestMissing ? firstRateDay(stored) : undefined)
          : null,
      atMaturity: maturityView(maturity, terms, asOf, readings),
      lastCheck,
    };
  }

  /**
   * A bank-balance check against the replay. With the interest of the account's days missing
   * (DEP-ACCOUNT) the replay is a floor, not what the bank should show, so no calculated figure
   * and no difference are stated: missing is not zero.
   */
  private checkOf(stored: Stored, terms: DepositTerms, check: Stored['checks'][number]) {
    if (accountInterestMissing(stored))
      return {
        checkedOn: check.checkedOn,
        bankBalance: check.bankBalance,
        calculated: null,
        difference: null,
      };
    const calculated = bankBalanceOf(
      terms,
      projectDeposit(terms, movementsOf(stored), check.checkedOn),
    );
    return {
      checkedOn: check.checkedOn,
      bankBalance: check.bankBalance,
      calculated,
      difference: centsText(
        canonicalDecimalToAtoms(check.bankBalance) - canonicalDecimalToAtoms(calculated),
      ),
    };
  }

  private detail(
    stored: Stored,
    asOf: string,
    converters: Map<AccountingCurrency, FxConverter>,
    readings: InflationReadings | undefined,
  ) {
    const terms = termsOf(stored);
    const projection = projectDeposit(terms, movementsOf(stored), asOf);
    // Missing is not zero (DEP-ACCOUNT): a period with a day before the account's first rate has
    // unknown interest, so it is not listed; with no rate at all there are no periods to list.
    const firstRate = firstRateDay(stored);
    const missing = accountInterestMissing(stored);
    const periods = missing
      ? terms.capitalized
        ? []
        : projection.periods.filter((period) => firstRate !== undefined && period.from >= firstRate)
      : projection.periods;
    // One replay gives the money held at the start of every period.
    const held = depositBalances(
      terms,
      movementsOf(stored),
      periods.map((period) => period.from),
    );
    const official =
      readings && !missing ? periodsAfterInflation(periods, held, readings.official) : undefined;
    const personal =
      readings && !missing ? periodsAfterInflation(periods, held, readings.personal) : undefined;
    // The value by month from the start, each movement day and the day asked.
    const dates = chartDates(
      terms.startDate,
      asOf,
      movementsOf(stored).map((movement) => movement.date),
    );
    const chart =
      readings && !missing
        ? depositChart(
            dates,
            depositBalances(terms, movementsOf(stored), dates),
            movementsOf(stored),
            asOf,
            readings,
          )
        : [];
    return {
      ...this.view(stored, asOf, converters, readings),
      asOf,
      // Only what was on record by the asked day, so a past view shows no later activity.
      rates: stored.rates
        .filter((rate) => rate.effectiveFrom <= asOf)
        .map(({ effectiveFrom, ratePercent }) => ({ effectiveFrom, ratePercent })),
      movements: stored.movements
        .filter((row) => row.occurredOn <= asOf)
        .map((row) => ({
          id: row.id,
          date: row.occurredOn,
          kind: row.kind,
          amount: row.amount,
          comment: row.comment,
        })),
      chart,
      periods: periods.map((period, index) => ({
        ...period,
        afterInflation: {
          official: official?.[index] ?? null,
          personal: personal?.[index] ?? null,
        },
      })),
      interestPosted: missing ? null : projection.interestPosted,
      // Payouts are entered facts, even when unknown interest makes replayed due a lower bound.
      interestPaidOut: centsText(
        movementsOf(stored).reduce(
          (sum, movement) =>
            movement.date <= asOf && movement.kind === 'interest-payout'
              ? sum + canonicalDecimalToAtoms(movement.amount)
              : sum,
          0n,
        ),
      ),
      interestForfeited: projection.interestForfeited,
      checks: stored.checks
        .filter((check) => check.checkedOn <= asOf)
        .map((check) => ({ id: check.id, ...this.checkOf(stored, terms, check) }))
        .reverse(),
    };
  }
}

/** A deposit its movements closed, one past its end date, or one still running. */
const depositStatus = (closedOn: string | null, ended: boolean) =>
  closedOn !== null ? ('closed' as const) : ended ? ('matured' as const) : ('active' as const);

/** The rate in force on the day. */
function statedRatePercent(stored: Stored, terms: DepositTerms, asOf: string) {
  const inForce = [...terms.rates].reverse().find((rate) => rate.effectiveFrom <= asOf);
  // A term deposit read before its first rate still shows that rate; an account has none until
  // a rate takes effect, and a missing rate is not stated as 0%.
  return (
    inForce?.ratePercent ??
    (stored.deposit.kind === 'account' ? null : (terms.rates[0]?.ratePercent ?? null))
  );
}

/**
 * Missing is not zero: the days of an account before its first rate have unknown interest, and a
 * day with no rate in force has none to state, so those figures are not stated.
 */
function interestGaps(
  stored: Stored,
  terms: DepositTerms,
  now: ReturnType<typeof projectDeposit>,
  asOf: string,
) {
  const interestMissing = accountInterestMissing(stored);
  const noRate = noRateInForceOn(stored, asOf);
  // Missing capitalized interest would itself earn interest in every later period.
  const incompleteInterest = noRate || (interestMissing && terms.capitalized);
  const periodStart = now.periods.at(-1)?.to ?? terms.startDate;
  const incompleteAccrual =
    incompleteInterest || (interestMissing && periodStart < (firstRateDay(stored) ?? asOf));
  return { interestMissing, noRate, incompleteInterest, incompleteAccrual };
}

/** What a term deposit still running will hold on its end date; null without one. */
function maturityView(
  maturity: ReturnType<typeof projectDeposit> | null,
  terms: DepositTerms,
  asOf: string,
  readings: InflationReadings | undefined,
) {
  return maturity
    ? {
        date: terms.endDate as string,
        balance: maturity.balance,
        interest: centsText(canonicalDecimalToAtoms(maturity.interestPosted)),
        // The balance on the end date in the money of the day asked (null past the end).
        inTodaysMoney: readings
          ? inTodaysMoney(maturity.balance, asOf, terms.endDate as string, readings)
          : { official: null, personal: null },
      }
    : null;
}

/**
 * DEP-RATE: refuses a rate change dated in the future, outside the term, on or after the day the
 * deposit closed, or one a recorded movement could not stand.
 */
function assertRateChange(stored: Stored, input: RateInput) {
  if (input.effectiveFrom > moscowDate(new Date()))
    throw new UnprocessableEntityException('The rate change date is in the future');
  // A term deposit opens with its rate; an account entered without one may be given its first
  // rate from its opening day, so that day's interest is not lost.
  const firstRateOfAccount =
    stored.deposit.kind === 'account' &&
    !stored.rates.some((rate) => rate.effectiveFrom === stored.deposit.startDate);
  if (
    (firstRateOfAccount
      ? input.effectiveFrom < stored.deposit.startDate
      : input.effectiveFrom <= stored.deposit.startDate) ||
    (stored.deposit.endDate !== null && input.effectiveFrom >= stored.deposit.endDate)
  )
    throw new UnprocessableEntityException('The rate must change inside the term');
  const next: DepositTerms = {
    ...termsOf(stored),
    rates: [
      ...stored.rates.filter((rate) => rate.effectiveFrom !== input.effectiveFrom),
      input,
    ].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1)),
  };
  const closedOn = projectDeposit(
    termsOf(stored),
    movementsOf(stored),
    stored.deposit.endDate ?? moscowDate(new Date()),
  ).closedOn;
  if (closedOn !== null && input.effectiveFrom >= closedOn)
    throw new UnprocessableEntityException('The deposit was closed before that date');
  if (firstImpossibleMovement(next, movementsOf(stored)) !== -1)
    throw new ConflictException('A recorded movement depends on the earlier rate');
}

/** The day the first rate of a deposit takes effect, or undefined when it has none. */
const firstRateDay = (stored: Stored): string | undefined =>
  stored.rates.map((rate) => rate.effectiveFrom).sort()[0];

/** A snapshot may look one year ahead; the figures are replayed day by day up to it. */
const latestSnapshot = (today: string) => `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;

/** The recorded movements with new ones of one day placed after those already on that day. */
function withMovements(
  movements: readonly DepositMovement[],
  added: readonly DepositMovement[],
): DepositMovement[] {
  return stableByDate([...movements, ...added]);
}

/** Movements in date order, equal dates keeping the order they were given. */
function stableByDate(movements: DepositMovement[]): DepositMovement[] {
  return movements
    .map((movement, index) => ({ movement, index }))
    .sort((a, b) =>
      a.movement.date < b.movement.date
        ? -1
        : a.movement.date > b.movement.date
          ? 1
          : a.index - b.index,
    )
    .map(({ movement }) => movement);
}
