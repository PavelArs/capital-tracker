import { accountingApi } from '@api/accounting.api';
import { assetRewardsApi, type RewardReceipt } from '@api/asset-rewards.api';
import { type FxRatesReport, fxRatesApi } from '@api/fx-rates.api';
import { type HiddenAsset, hiddenAssetsApi } from '@api/hidden-assets.api';
import type { Operation } from '@api/operations.api';
import { ownedTransfersApi, type TransferReceipt } from '@api/owned-transfers.api';
import { type PortfolioAsset, portfolioAssetsApi } from '@api/portfolio-assets.api';
import { type PortfolioValuation, portfolioValuationApi } from '@api/portfolio-valuation.api';
import { type JournalState, type TradeReceipt, tradesApi } from '@api/trades.api';
import { type WalletAddress, walletAddressesApi } from '@api/wallet-addresses.api';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AxiosError, AxiosHeaders } from 'axios';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AddTransactionDialog, { byAllocation, splitAssets } from './AddTransactionDialog';
import {
  addDecimal,
  bankRate,
  decimal,
  problems,
  purposeTradeFromEntry,
  rewardFromEntry,
  subtractDecimal,
  type TransactionEntry,
  tradeFromEntry,
  transferFromEntry,
} from './add-transaction';

// Synthetic accounts, assets, dates and rates only (CUR-PAID-RUB).
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const asset = (
  n: number,
  name: string,
  symbol: string | null,
  assetType: PortfolioAsset['assetType'],
) =>
  ({
    id: id(n),
    name,
    symbol,
    namespace: 'manual',
    assetType,
    valuationCurrency: 'USD',
    priceSource: 'market',
    createdAt: '2025-01-01T00:00:00.000Z',
  }) satisfies PortfolioAsset;
const bitcoin = asset(1, 'Bitcoin', 'BTC', 'crypto');
const ether = asset(2, 'Ether', 'ETH', 'crypto');
const dollars = asset(3, 'US dollar', 'USD', 'fiat');
const tether = asset(4, 'Tether', 'USDT', 'crypto');
const report = (date: string, usd: string | null, eur: string | null): FxRatesReport => ({
  date,
  source: 'cbr',
  rates: [
    { currency: 'USD', rubPerUnit: usd, date: usd ? date : null },
    { currency: 'EUR', rubPerUnit: eur, date: eur ? date : null },
  ],
  sync: null,
});
const journal = (accountId: string, journalRevision: number) =>
  ({
    accountId,
    eligible: false,
    ineligibilityReason: 'already-initialized',
    journal: { journalRevision } as JournalState['journal'],
  }) as JournalState;

const entry: TransactionEntry = {
  side: 'buy',
  instrumentId: id(1),
  amount: '0,01',
  date: '2025-06-02',
  time: '',
  total: '80 000',
  currency: 'RUB',
  rate: '80',
  rateEdited: false,
  fee: '',
  comment: '',
};
const identity = { requestId: id(9), expectedJournalRevision: 4 };

describe('PAID-ENTRY the transaction entry becomes a trade in the currency paid', () => {
  it('reads typed decimals and the Bank of Russia rate per USD', () => {
    expect(decimal('1 000,50')).toBe('1000.50');
    expect(decimal('1e3')).toBeNull();
    expect(bankRate('RUB', report('2025-06-02', '80.1234', '90'))).toBe('80.1234');
    expect(bankRate('EUR', report('2025-06-02', '78.5', '90'))).toBe('0.872222');
    expect(bankRate('EUR', report('2025-06-02', '78.5', null))).toBeNull();
    expect(bankRate('RUB', report('2025-06-02', null, null))).toBeNull();
  });

  it('sends rubles for the server to convert, with the rate only when the owner changed it', () => {
    expect(tradeFromEntry(entry, identity)).toEqual({
      instrumentId: id(1),
      side: 'buy',
      occurredAt: '2025-06-02T00:00:00.000Z',
      quantity: '0.01',
      paid: { currency: 'RUB', gross: '80000', fee: '0' },
      settlementCurrency: 'RUB',
      ...identity,
    });
    // Buying the cash itself is not settled in it.
    expect(tradeFromEntry(entry, identity, undefined, false)).not.toHaveProperty(
      'settlementCurrency',
    );
    expect(
      tradeFromEntry(
        { ...entry, rate: '79,5', rateEdited: true, time: '14:30', fee: '50' },
        identity,
      ),
    ).toMatchObject({
      occurredAt: '2025-06-02T14:30:00.000Z',
      paid: { currency: 'RUB', gross: '80000', fee: '50', perUsd: '79.5' },
    });
  });

  it('OPS-SAME-DAY leaves the order to the server unless an edit keeps its place', () => {
    expect(tradeFromEntry(entry, identity)).not.toHaveProperty('orderWithinTimestamp');
    expect(tradeFromEntry(entry, identity, 3)).toMatchObject({ orderWithinTimestamp: 3 });
  });

  it('OPS-COMMENT sends a trimmed comment and nothing for a blank one', () => {
    expect(tradeFromEntry({ ...entry, comment: '  From savings \n' }, identity)).toMatchObject({
      comment: 'From savings',
    });
    expect(tradeFromEntry({ ...entry, comment: '   ' }, identity)).not.toHaveProperty('comment');
  });

  it('counts USD, USDT and USDC as USD amounts', () => {
    for (const currency of ['USD', 'USDT', 'USDC'] as const) {
      const trade = tradeFromEntry({ ...entry, currency, total: '1000', fee: '1.5' }, identity);
      expect(trade).toMatchObject({ grossUsd: '1000', feeUsd: '1.5' });
      expect(trade).not.toHaveProperty('paid');
    }
  });
  it('PR-OPS-2 builds income, a fee, a reward and a transfer from the entry', () => {
    const usd = { ...entry, currency: 'USD' as const, total: '850', amount: '0.01' };
    expect(purposeTradeFromEntry(usd, 'income', identity)).toEqual({
      instrumentId: id(1),
      side: 'buy',
      occurredAt: '2025-06-02T00:00:00.000Z',
      quantity: '0.01',
      grossUsd: '850',
      feeUsd: '0',
      purpose: 'income',
      ...identity,
    });
    expect(purposeTradeFromEntry(usd, 'fee', identity, 1)).toMatchObject({
      side: 'sell',
      grossUsd: '850',
      feeUsd: '850',
      purpose: 'fee',
      orderWithinTimestamp: 1,
    });
    expect(rewardFromEntry({ ...usd, total: '' }, 'reward', identity)).toMatchObject({
      category: 'other',
      acquisitionBasisUsd: null,
      incomeValueUsd: null,
    });
    const moved = transferFromEntry(
      { ...usd, fee: '0,0001' },
      { requestId: id(9), expectedFromJournalRevision: 4, expectedToJournalRevision: 0 },
    );
    expect(moved).toMatchObject({ feeInstrumentId: id(1), feeQuantity: '0.0001' });
    expect(moved).not.toHaveProperty('orderWithinTimestamp');
    expect(
      transferFromEntry(usd, {
        requestId: id(9),
        expectedFromJournalRevision: 4,
        expectedToJournalRevision: 0,
      }),
    ).toMatchObject({ feeInstrumentId: null, feeQuantity: '0' });
    expect(addDecimal('0.4999', '0.0001')).toBe('0.5');
    expect(subtractDecimal('0.5', '0.0001')).toBe('0.4999');
    expect(subtractDecimal('0.0001', '0.5')).toBe('0');
    expect(problems({ ...usd, total: '' }, '2026-01-01', 'airdrop').has('total')).toBe(false);
    expect(problems({ ...usd, total: '' }, '2026-01-01', 'expense').has('total')).toBe(true);
    expect(problems({ ...usd, total: '' }, '2026-01-01', 'transfer').size).toBe(0);
  });
});

describe('CUR-PAID-RUB the Add transaction window', () => {
  const create = vi.fn();
  const correct = vi.fn();
  const available = vi.fn();
  const rates = vi.fn();
  beforeEach(() => {
    vi.spyOn(portfolioAssetsApi, 'listAll').mockResolvedValue([bitcoin, ether, dollars]);
    vi.spyOn(walletAddressesApi, 'list').mockResolvedValue([]);
    vi.spyOn(accountingApi, 'listAccounts').mockResolvedValue({
      items: [
        {
          id: id(11),
          name: 'Hardware wallet',
          kind: null,
          currentRevision: 0,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
        {
          id: id(12),
          name: 'No journal',
          kind: null,
          currentRevision: 0,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
        {
          id: id(13),
          name: 'Exchange',
          kind: null,
          currentRevision: 0,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });
    vi.spyOn(tradesApi, 'state').mockImplementation(async (account) =>
      account === id(12)
        ? ({
            accountId: account,
            eligible: true,
            ineligibilityReason: null,
            journal: null,
          } as JournalState)
        : journal(account, account === id(11) ? 4 : 7),
    );
    rates.mockImplementation(async (date?: string) =>
      date === '2025-05-01' ? report(date, null, null) : report(date ?? '', '78.5', '90'),
    );
    vi.spyOn(fxRatesApi, 'get').mockImplementation(rates);
    create.mockResolvedValue({} as TradeReceipt);
    vi.spyOn(tradesApi, 'create').mockImplementation(create);
    correct.mockResolvedValue({} as TradeReceipt);
    vi.spyOn(tradesApi, 'correct').mockImplementation(correct);
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '100',
    }));
    vi.spyOn(tradesApi, 'available').mockImplementation(available);
    vi.spyOn(portfolioValuationApi, 'get').mockResolvedValue({
      assets: [
        { instrumentId: id(1), priceSource: 'market', price: { value: '85053.34' } },
        { instrumentId: id(3), priceSource: 'fixed', price: { value: '1' } },
      ],
    } as PortfolioValuation);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    create.mockReset();
    correct.mockReset();
    available.mockReset();
    rates.mockReset();
  });

  const open = async (editing?: Operation) => {
    const onSaved = vi.fn();
    render(
      <MemoryRouter>
        <AddTransactionDialog onClose={vi.fn()} onSaved={onSaved} editing={editing} />
      </MemoryRouter>,
    );
    const dialog = screen.getByRole('dialog', {
      name: editing ? 'Edit transaction' : 'Add transaction',
    });
    await within(dialog).findByRole('group', { name: 'Asset' });
    return { dialog, onSaved };
  };

  it('DIALOG-CLOSE closes from the ✕ at the right of the title', async () => {
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <AddTransactionDialog onClose={onClose} onSaved={vi.fn()} />
      </MemoryRouter>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' });
    await within(dialog).findByRole('group', { name: 'Asset' });
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('fills the Bank of Russia rate of the date and saves rubles as paid', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    // Cash is not traded here; an account without a journal starts one with its first trade.
    expect(view.queryByRole('button', { name: /USD$/ })).not.toBeInTheDocument();
    expect(view.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Hardware wallet',
      'No journal',
      'Exchange',
    ]);
    await user.type(view.getByLabelText('Amount'), '0.01');
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2025-06-08');
    await user.click(view.getByRole('radio', { name: 'RUB' }));
    expect(await view.findByDisplayValue('78.5')).toBe(view.getByLabelText('Exchange rate'));
    expect(rates).toHaveBeenLastCalledWith('2025-06-08');
    expect(
      view.getByText(/Bank of Russia rate on the selected date, filled in automatically/),
    ).toBeInTheDocument();
    await user.type(view.getByLabelText('Total paid'), '78500');
    expect(view.getByLabelText('Price per BTC')).toHaveValue('7,850,000');
    expect(view.getByText('Cost $1,000.00')).toBeInTheDocument();
    await user.selectOptions(view.getByLabelText('Wallet or account'), 'Exchange');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(id(13), {
      instrumentId: id(1),
      side: 'buy',
      occurredAt: '2025-06-08T00:00:00.000Z',
      quantity: '0.01',
      paid: { currency: 'RUB', gross: '78500', fee: '0' },
      settlementCurrency: 'RUB',
      requestId: expect.any(String),
      expectedJournalRevision: 7,
    });
  });

  it('BYBIT-P2P a purchase started from a waiting Bybit trade opens in its account, of its coin, before it, in rubles', async () => {
    const user = userEvent.setup();
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, dollars, tether]);
    const onSaved = vi.fn();
    render(
      <MemoryRouter>
        <AddTransactionDialog
          onClose={vi.fn()}
          onSaved={onSaved}
          preset={{
            accountId: id(13),
            accountName: 'Exchange',
            symbol: 'usdt',
            date: '2025-06-08',
            time: '18:04',
            currency: 'RUB',
            note: 'Synthetic note on what the purchase pays for.',
          }}
        />
      </MemoryRouter>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Add transaction' });
    const view = within(dialog);
    await view.findByRole('group', { name: 'Asset' });
    expect(view.getByText('Synthetic note on what the purchase pays for.')).toBeInTheDocument();
    await waitFor(() => expect(view.getByLabelText('Wallet or account')).toHaveValue(id(13)));
    expect(view.getByLabelText('Date')).toHaveValue('2025-06-08');
    expect(view.getByLabelText('Time, UTC (optional)')).toHaveValue('18:04');
    expect(await view.findByDisplayValue('78.5')).toBe(view.getByLabelText('Exchange rate'));
    // The account is the trade's, not the one holding the most of the first asset.
    expect(available).not.toHaveBeenCalledWith(id(11), expect.anything());
    await user.type(view.getByLabelText('Amount'), '1000');
    await user.type(view.getByLabelText('Total paid'), '81000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(id(13), {
      instrumentId: tether.id,
      side: 'buy',
      occurredAt: '2025-06-08T18:04:00.000Z',
      quantity: '1000',
      paid: { currency: 'RUB', gross: '81000', fee: '0' },
      settlementCurrency: 'RUB',
      requestId: expect.any(String),
      expectedJournalRevision: 7,
    });
  });

  const p2p = (accountId: string, accountName: string) => ({
    accountId,
    accountName,
    symbol: 'USDT',
    date: '2025-06-08',
    time: '18:04',
    currency: 'RUB' as const,
    note: 'Synthetic note on what the purchase pays for.',
  });

  it('BYBIT-P2P the purchase is of the USDT the trades wait for: the oldest priced by the market, never one priced by hand', async () => {
    const user = userEvent.setup();
    const byHand = {
      ...asset(5, 'Tether by hand', 'USDT', 'crypto'),
      priceSource: 'manual' as const,
      createdAt: '2024-01-01T00:00:00.000Z',
    };
    const later = {
      ...asset(6, 'Tether again', 'USDT', 'crypto'),
      createdAt: '2025-06-01T00:00:00.000Z',
    };
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, byHand, later, tether]);
    const onSaved = vi.fn();
    render(
      <MemoryRouter>
        <AddTransactionDialog
          onClose={vi.fn()}
          onSaved={onSaved}
          preset={p2p(id(13), 'Exchange')}
        />
      </MemoryRouter>,
    );
    const view = within(screen.getByRole('dialog', { name: 'Add transaction' }));
    await waitFor(() => expect(view.getByLabelText('Wallet or account')).toHaveValue(id(13)));
    await user.type(view.getByLabelText('Amount'), '1000');
    await user.type(view.getByLabelText('Total paid'), '81000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(
      id(13),
      expect.objectContaining({ instrumentId: tether.id }),
    );
  });

  it('BYBIT-P2P with no USDT priced by the market, no other coin is chosen for the purchase', async () => {
    const byHand = {
      ...asset(5, 'Tether by hand', 'USDT', 'crypto'),
      priceSource: 'manual' as const,
    };
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, byHand]);
    render(
      <MemoryRouter>
        <AddTransactionDialog
          onClose={vi.fn()}
          onSaved={vi.fn()}
          preset={p2p(id(13), 'Exchange')}
        />
      </MemoryRouter>,
    );
    const view = within(screen.getByRole('dialog', { name: 'Add transaction' }));
    await waitFor(() => expect(view.getByLabelText('Wallet or account')).toHaveValue(id(13)));
    const group = view.getByRole('group', { name: 'Asset' });
    for (const chip of within(group).getAllByRole('button'))
      expect(chip).not.toHaveAttribute('aria-pressed', 'true');
  });

  it('BYBIT-P2P an account whose records have not started says so instead of the purchase note', async () => {
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, tether]);
    vi.mocked(tradesApi.state).mockImplementation(async (account) =>
      account === id(12)
        ? ({
            accountId: account,
            eligible: false,
            ineligibilityReason: null,
            journal: null,
          } as JournalState)
        : journal(account, 7),
    );
    render(
      <MemoryRouter>
        <AddTransactionDialog
          onClose={vi.fn()}
          onSaved={vi.fn()}
          preset={p2p(id(12), 'Old exchange')}
        />
      </MemoryRouter>,
    );
    const view = within(screen.getByRole('dialog', { name: 'Add transaction' }));
    expect(
      await view.findByText(
        "The records of Old exchange have not started: it was opened with balances, so start them on Manual accounts first. This purchase can't go there until then.",
      ),
    ).toBeInTheDocument();
    expect(
      view.queryByText('Synthetic note on what the purchase pays for.'),
    ).not.toBeInTheDocument();
    // Nor does it go into another account in its place.
    expect(view.getByRole('button', { name: 'Save transaction' })).toBeDisabled();
  });

  it('BYBIT-P2P a hidden USDT the trades are paid from is not swapped for a newer one', async () => {
    const later = {
      ...asset(6, 'Tether again', 'USDT', 'crypto'),
      createdAt: '2025-06-01T00:00:00.000Z',
    };
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, tether, later]);
    vi.spyOn(hiddenAssetsApi, 'list').mockResolvedValue([
      { instrumentId: tether.id } as HiddenAsset,
    ]);
    render(
      <MemoryRouter>
        <AddTransactionDialog
          onClose={vi.fn()}
          onSaved={vi.fn()}
          preset={p2p(id(13), 'Exchange')}
        />
      </MemoryRouter>,
    );
    const view = within(screen.getByRole('dialog', { name: 'Add transaction' }));
    await waitFor(() => expect(view.getByLabelText('Wallet or account')).toHaveValue(id(13)));
    const group = view.getByRole('group', { name: 'Asset' });
    await waitFor(() => expect(within(group).queryAllByText('USDT')).toHaveLength(1));
    for (const chip of within(group).getAllByRole('button'))
      expect(chip).not.toHaveAttribute('aria-pressed', 'true');
  });

  it('CASH-CONVERT does not swap in the Convert form while another type is being saved', async () => {
    const user = userEvent.setup();
    let finish: (receipt: TradeReceipt) => void = () => undefined;
    create.mockReturnValueOnce(new Promise<TradeReceipt>((resolve) => (finish = resolve)));
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '0.01');
    await user.type(view.getByLabelText('Total paid'), '1000');
    await user.click(view.getByRole('button', { name: 'More' }));
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(view.getByRole('radio', { name: 'Convert' })).toBeDisabled();
    finish({} as TradeReceipt);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('asks for the rate of a typed date only when the date field loses focus', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'RUB' }));
    await waitFor(() => expect(rates).toHaveBeenCalled());
    rates.mockClear();
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2025-06-08');
    expect(rates).not.toHaveBeenCalled();
    await user.tab();
    await waitFor(() => expect(rates).toHaveBeenCalledWith('2025-06-08'));
    expect(await view.findByDisplayValue('78.5')).toBe(view.getByLabelText('Exchange rate'));
  });

  it('shows a field problem when the field loses focus and clears it once fixed', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    const amount = view.getByLabelText('Amount');
    await user.click(amount);
    await user.type(amount, 'abc');
    expect(view.queryByText('Enter an amount greater than 0')).not.toBeInTheDocument();
    await user.tab();
    expect(view.getByText('Enter an amount greater than 0')).toBeInTheDocument();
    await user.click(amount);
    await user.clear(amount);
    await user.type(amount, '2');
    expect(view.queryByText('Enter an amount greater than 0')).not.toBeInTheDocument();
  });

  it('checks a typed date when the date field loses focus and clears the problem once fixed', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    const date = view.getByLabelText('Date');
    await user.clear(date);
    await user.type(date, '2999-01-01');
    expect(view.queryByText('Choose a date, today or earlier')).not.toBeInTheDocument();
    await user.tab();
    expect(view.getByText('Choose a date, today or earlier')).toBeInTheDocument();
    await user.clear(date);
    await user.type(date, '2025-06-08');
    expect(view.queryByText('Choose a date, today or earlier')).not.toBeInTheDocument();
  });

  it('sends the rate the owner typed, and asks for one when none is stored', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('button', { name: /ETH$/ }));
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    await user.type(view.getByLabelText('Amount'), '1');
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2025-05-01');
    await user.click(view.getByRole('radio', { name: 'EUR' }));
    expect(
      await view.findByText(
        /No Bank of Russia rate is stored for this date; enter the rate you paid/,
      ),
    ).toBeInTheDocument();
    await user.type(view.getByLabelText('Total received'), '1800');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(view.getByText('Enter the rate you paid')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    await user.type(view.getByLabelText('Exchange rate'), '0,9');
    expect(view.getByText('Proceeds $2,000.00')).toBeInTheDocument();
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).toMatchObject({
      instrumentId: id(2),
      side: 'sell',
      paid: { currency: 'EUR', gross: '1800', fee: '0', perUsd: '0.9' },
      expectedJournalRevision: 4,
    });
  });

  it('explains a refusal without closing, and a retry keeps the request id', async () => {
    const user = userEvent.setup();
    create.mockRejectedValueOnce(
      new AxiosError('conflict', '409', undefined, undefined, {
        status: 409,
        statusText: 'Conflict',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { message: 'Trade request conflicts with saved state' },
      }),
    );
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '0.01');
    await user.type(view.getByLabelText('Total paid'), '1000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(await view.findByRole('alert')).toHaveTextContent(/does not fit the saved history/);
    expect(onSaved).not.toHaveBeenCalled();
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create.mock.calls[1][1].requestId).toBe(create.mock.calls[0][1].requestId);
    expect(create.mock.calls[0][1]).toMatchObject({ grossUsd: '1000', feeUsd: '0' });
  });

  it('OPS-ADD-BUY saves the first trade of an account without a journal', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '0.00918359');
    await user.type(view.getByLabelText('Total paid'), '1000');
    await user.click(view.getByRole('radio', { name: 'USDT' }));
    await user.selectOptions(view.getByLabelText('Wallet or account'), 'No journal');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(
      id(12),
      expect.objectContaining({
        quantity: '0.00918359',
        grossUsd: '1000',
        feeUsd: '0',
        expectedJournalRevision: 0,
      }),
    );
  });

  it('PR-OPS-2 records income at its value as money added, without a settlement', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Income' }));
    expect(view.queryByLabelText('Price per BTC')).not.toBeInTheDocument();
    expect(view.queryByRole('radiogroup', { name: 'Paid in' })).not.toBeInTheDocument();
    await user.type(view.getByLabelText('Amount'), '0.01');
    expect(view.getByText(/Counts as money added/)).toBeInTheDocument();
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(view.getByText('Enter what it was worth on that date')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    // Market today: 0.01 BTC at the latest price.
    await user.click(view.getByRole('button', { name: 'Use' }));
    expect(view.getByLabelText('Value')).toHaveValue('850.53');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(id(11), {
      instrumentId: id(1),
      side: 'buy',
      // Today without a time is the current minute (OPS-SAME-DAY).
      occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/),
      quantity: '0.01',
      grossUsd: '850.53',
      feeUsd: '0',
      purpose: 'income',
      requestId: expect.any(String),
      expectedJournalRevision: 4,
    });
  });

  it('PR-OPS-2 limits a gift sent and a fee to what the account holds', async () => {
    const user = userEvent.setup();
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '0.2',
    }));
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('button', { name: 'More' }));
    await user.click(view.getByRole('radio', { name: 'Gift' }));
    await user.click(view.getByRole('radio', { name: 'Sent' }));
    expect(view.queryByRole('button', { name: 'Other asset' })).not.toBeInTheDocument();
    expect(await view.findByText(/Available in Hardware wallet: 0\.2 BTC/)).toBeInTheDocument();
    await user.type(view.getByLabelText('Amount'), '0.3');
    // The warning waits for the owner to leave the amount.
    expect(view.queryByRole('alert')).not.toBeInTheDocument();
    await user.tab();
    expect(view.getByRole('alert')).toHaveTextContent(/Only 0\.2 BTC is available/);
    await user.clear(view.getByLabelText('Amount'));
    await user.type(view.getByLabelText('Amount'), '0.1');
    await user.type(view.getByLabelText('Value'), '8000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).toMatchObject({
      side: 'sell',
      quantity: '0.1',
      grossUsd: '8000',
      feeUsd: '0',
      purpose: 'gift-sent',
    });
    expect(create.mock.calls[0][1]).not.toHaveProperty('settlementCurrency');
  });

  it('PR-OPS-2 moves coins between two accounts with the fee in the same coin', async () => {
    const user = userEvent.setup();
    const transferCreate = vi
      .spyOn(ownedTransfersApi, 'create')
      .mockResolvedValue({} as TransferReceipt);
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '0.5',
    }));
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Transfer' }));
    expect(view.queryByLabelText('Wallet or account')).not.toBeInTheDocument();
    expect(view.getByLabelText('From')).toHaveValue(id(11));
    expect(view.getByLabelText('To')).toHaveValue(id(12));
    await user.click(view.getByText('More options: time, fee'));
    await user.type(view.getByLabelText('Fee (optional)'), '0.0001');
    await user.click(await view.findByRole('button', { name: 'Use all' }));
    expect(view.getByLabelText('Amount')).toHaveValue('0.4999');
    await user.selectOptions(view.getByLabelText('To'), 'Hardware wallet');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(view.getByText('Choose a different wallet')).toBeInTheDocument();
    await user.selectOptions(view.getByLabelText('To'), 'Exchange');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(transferCreate).toHaveBeenCalledWith({
      requestId: expect.any(String),
      expectedFromJournalRevision: 4,
      expectedToJournalRevision: 7,
      assertInternal: true,
      instrumentId: id(1),
      occurredAt: expect.any(String),
      quantity: '0.4999',
      feeInstrumentId: id(1),
      feeQuantity: '0.0001',
      fromAccountId: id(11),
      toAccountId: id(13),
    });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    [
      'XFER-REFUSED names the account a new transfer would leave short',
      {
        message: 'An account does not hold enough for this transfer',
        dependent: {
          operationId: `transfer:${id(41)}`,
          accountId: id(11),
          instrumentId: id(1),
          occurredAt: '2025-07-01T00:00:00.000Z',
        },
      },
      /Hardware wallet does not hold enough BTC on Jul 1, 2025 for this transfer/,
    ],
    [
      'XFER-REFUSED names the account whose records start after the date',
      {
        message: 'The records of an account start after this entry',
        coverage: { accountId: id(13), coverageFrom: '2999-01-01T00:00:00.000Z' },
      },
      /The records of Exchange start on Jan 1, 2999, after this transaction on /,
    ],
    [
      'XFER-REFUSED names the account opened with balances whose records have not started',
      {
        message: 'The records of an account have not started',
        coverage: { accountId: id(13), coverageFrom: null },
      },
      /The records of Exchange have not started: it was opened with balances, so start them on Manual accounts first/,
    ],
  ])('%s', async (_name, data, expected) => {
    const user = userEvent.setup();
    vi.spyOn(ownedTransfersApi, 'create').mockRejectedValue(
      new AxiosError('conflict', '409', undefined, undefined, {
        status: 409,
        statusText: 'Conflict',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data,
      }),
    );
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '5',
    }));
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Transfer' }));
    await user.selectOptions(view.getByLabelText('To'), 'Exchange');
    await user.type(view.getByLabelText('Amount'), '0.1');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(await view.findByRole('alert')).toHaveTextContent(expected);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('PR-OPS-2 saves an airdrop of unknown value as a reward without a cost', async () => {
    const user = userEvent.setup();
    const rewardCreate = vi.spyOn(assetRewardsApi, 'create').mockResolvedValue({} as RewardReceipt);
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('button', { name: 'More' }));
    await user.click(view.getByRole('radio', { name: 'Airdrop' }));
    await user.click(view.getByRole('button', { name: /ETH$/ }));
    await user.type(view.getByLabelText('Amount'), '5');
    expect(view.getByLabelText('Value (optional)')).toHaveValue('');
    await user.selectOptions(view.getByLabelText('Wallet or account'), 'No journal');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(rewardCreate).toHaveBeenCalledWith(id(12), {
      requestId: expect.any(String),
      expectedJournalRevision: 0,
      assertReward: true,
      instrumentId: id(2),
      category: 'airdrop',
      occurredAt: expect.any(String),
      quantity: '5',
      acquisitionBasisUsd: null,
      incomeValueUsd: null,
    });
  });

  it('OPS-OVERSPEND shows what the account holds on the date, refuses more and fills Use all', async () => {
    const user = userEvent.setup();
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '0.2',
    }));
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2026-04-01');
    await user.tab();
    expect(await view.findByText(/Available in Hardware wallet: 0\.2 BTC/)).toBeInTheDocument();
    expect(available).toHaveBeenLastCalledWith(id(11), {
      instrumentId: id(1),
      at: '2026-04-01T00:00:00.000Z',
    });
    await user.type(view.getByLabelText('Amount'), '0.3');
    await user.tab();
    expect(view.getByRole('alert')).toHaveTextContent(
      'Only 0.2 BTC is available in Hardware wallet on Apr 1, 2026 · Use all',
    );
    expect(view.getByLabelText('Amount')).toHaveAttribute('aria-invalid', 'true');
    await user.type(view.getByLabelText('Total received'), '16000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(create).not.toHaveBeenCalled();
    await user.click(view.getByRole('button', { name: 'Use all' }));
    expect(view.getByLabelText('Amount')).toHaveValue('0.2');
    expect(view.queryByRole('alert')).toBeNull();
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).toMatchObject({ side: 'sell', quantity: '0.2' });
  });

  it('err-form copy: a whole property without a ticker is counted as "1 unit", a coin keeps its ticker', async () => {
    const user = userEvent.setup();
    const studio = {
      ...asset(6, 'Studio apartment', null, 'manual'),
      priceSource: 'manual' as const,
    };
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, dollars, studio]);
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '1',
    }));
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2026-04-01');
    await user.tab();
    expect(await view.findByText(/Available in Hardware wallet: 1 BTC/)).toBeInTheDocument();
    await user.click(view.getByRole('button', { name: /Studio apartment/ }));
    expect(await view.findByText(/Available in Hardware wallet: 1 unit ·/)).toBeInTheDocument();
    await user.type(view.getByLabelText('Amount'), '2');
    await user.tab();
    expect(view.getByRole('alert')).toHaveTextContent(
      'Only 1 unit is available in Hardware wallet on Apr 1, 2026 · Use all',
    );
  });

  it('OPS-SAME-DAY a new sale dated today without a time stands for the current minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-07T15:59:30.000Z'));
    try {
      const user = userEvent.setup();
      available.mockImplementation(async (accountId, query) => ({
        accountId,
        ...query,
        journalRevision: 4,
        quantity: '1',
      }));
      const { dialog, onSaved } = await open();
      const view = within(dialog);
      await user.click(view.getByRole('radio', { name: 'Sell' }));
      expect(view.getByLabelText('Date')).toHaveValue('2026-10-07');
      expect(await view.findByText(/Available in Hardware wallet: 1 BTC/)).toBeInTheDocument();
      expect(available).toHaveBeenLastCalledWith(id(11), {
        instrumentId: id(1),
        at: '2026-10-07T15:59:00.000Z',
      });
      expect(view.getByLabelText('Time, UTC (optional)')).toHaveValue('');
      await user.type(view.getByLabelText('Amount'), '0.5');
      await user.type(view.getByLabelText('Total received'), '30000');
      await user.click(view.getByRole('button', { name: 'Save transaction' }));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(create.mock.calls[0][1]).toMatchObject({
        side: 'sell',
        occurredAt: '2026-10-07T15:59:00.000Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  const recorded: Operation = {
    id: `trade:${id(30)}`,
    kind: 'trade',
    type: 'buy',
    direction: 'in',
    occurredAt: '2025-06-13T00:00:00.000Z',
    orderWithinTimestamp: 2,
    asset: { instrumentId: id(1), symbol: 'BTC', name: 'Bitcoin' },
    quantity: '0.01',
    counterAsset: null,
    counterQuantity: null,
    valueUsd: '1000',
    estimatedValueUsd: null,
    costBasisUsd: null,
    feeUsd: '0',
    fee: null,
    paid: null,
    settlement: null,
    comment: 'First buy',
    classification: null,
    account: { id: id(11), name: 'Hardware wallet' },
    counterAccount: null,
    wallet: null,
    counterWallet: null,
    chain: null,
    status: 'recorded',
    source: 'manual',
    version: 1,
    value: '1000',
    estimatedValue: null,
    costBasis: null,
    feeValue: '0',
  };

  it('OPS-EDIT corrects a recorded buy in place, keeping its moment and place in the day', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open(recorded);
    const view = within(dialog);
    expect(view.getByLabelText('Amount')).toHaveValue('0.01');
    expect(view.getByLabelText('Total paid')).toHaveValue('1,000');
    expect(view.getByLabelText('Price per BTC')).toHaveValue('100,000');
    expect(view.getByLabelText('Date')).toHaveValue('2025-06-13');
    expect(view.getByLabelText('Comment')).toHaveValue('First buy');
    expect(view.getByLabelText('Wallet or account')).toBeDisabled();
    await user.clear(view.getByLabelText('Total paid'));
    await user.type(view.getByLabelText('Total paid'), '1010');
    await user.clear(view.getByLabelText('Comment'));
    await user.type(view.getByLabelText('Comment'), 'Corrected amount');
    await user.click(view.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create).not.toHaveBeenCalled();
    expect(correct).toHaveBeenCalledWith(id(11), id(30), {
      instrumentId: id(1),
      side: 'buy',
      occurredAt: '2025-06-13T00:00:00.000Z',
      orderWithinTimestamp: 2,
      quantity: '0.01',
      grossUsd: '1010',
      feeUsd: '0',
      comment: 'Corrected amount',
      settlementCurrency: 'USD',
      requestId: expect.any(String),
      expectedJournalRevision: 4,
    });
  });

  it('CASH-CONVERT a recorded conversion is corrected as the sale it is; Convert is for new ones', async () => {
    const user = userEvent.setup();
    const rubles = asset(5, 'Russian ruble', 'RUB', 'fiat');
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, dollars, rubles]);
    const conversion: Operation = {
      ...recorded,
      type: 'sell',
      direction: 'out',
      asset: { instrumentId: rubles.id, symbol: 'RUB', name: 'Russian ruble' },
      quantity: '72000',
      valueUsd: '800',
      value: '800',
      comment: null,
      settlement: {
        asset: { instrumentId: dollars.id, symbol: 'USD', name: 'US dollar' },
        quantity: '800',
      },
    };
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '80000',
    }));
    const { dialog, onSaved } = await open(conversion);
    const view = within(dialog);
    await user.click(view.getByRole('button', { name: 'More' }));
    expect(view.getByRole('radio', { name: 'Convert' })).toBeDisabled();
    expect(view.getByLabelText('Amount')).toHaveValue('72,000');
    await user.clear(view.getByLabelText('Total received'));
    await user.type(view.getByLabelText('Total received'), '810');
    await user.click(view.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(correct).toHaveBeenCalledWith(
      id(11),
      id(30),
      expect.objectContaining({
        instrumentId: rubles.id,
        side: 'sell',
        quantity: '72000',
        grossUsd: '810',
        settlementCurrency: 'USD',
      }),
    );
  });

  it('PR-OPS-2 corrects a transfer in place; other kinds of record stay unavailable', async () => {
    const user = userEvent.setup();
    const correctTransfer = vi
      .spyOn(ownedTransfersApi, 'correct')
      .mockResolvedValue({} as TransferReceipt);
    const { dialog, onSaved } = await open({
      ...recorded,
      id: `transfer:${id(40)}`,
      kind: 'transfer',
      type: 'transfer',
      direction: 'internal',
      valueUsd: null,
      feeUsd: null,
      fee: { asset: recorded.asset, quantity: '0.0001' },
      comment: null,
      classification: null,
      counterAccount: { id: id(13), name: 'Exchange' },
      version: 3,
    });
    const view = within(dialog);
    expect(view.getByRole('radio', { name: 'Transfer' })).toBeChecked();
    expect(view.getByRole('radio', { name: 'Buy' })).toBeDisabled();
    expect(view.getByLabelText('From')).toBeDisabled();
    expect(view.getByLabelText('To')).toHaveValue(id(13));
    expect(view.getByLabelText('Fee (optional)')).toHaveValue('0.0001');
    await user.clear(view.getByLabelText('Amount'));
    await user.type(view.getByLabelText('Amount'), '0.02');
    await user.click(view.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(correctTransfer).toHaveBeenCalledWith(id(40), {
      requestId: expect.any(String),
      expectedFromJournalRevision: 4,
      expectedToJournalRevision: 7,
      expectedVersion: 3,
      assertInternal: true,
      instrumentId: id(1),
      occurredAt: '2025-06-13T00:00:00.000Z',
      orderWithinTimestamp: 2,
      quantity: '0.02',
      feeInstrumentId: id(1),
      feeQuantity: '0.0001',
    });
    expect(available).toHaveBeenCalledWith(
      id(11),
      expect.objectContaining({ exclude: `transfer:${id(40)}` }),
    );
  });

  it('OPS-EDIT moved to another date lets the server place it and names what it would break', async () => {
    const user = userEvent.setup();
    correct.mockRejectedValueOnce(
      new AxiosError('conflict', '409', undefined, undefined, {
        status: 409,
        statusText: 'Conflict',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {
          message: 'A later operation depends on this trade',
          dependent: {
            operationId: `trade:${id(31)}`,
            accountId: id(11),
            instrumentId: id(1),
            occurredAt: '2025-07-01T00:00:00.000Z',
          },
        },
      }),
    );
    const { dialog, onSaved } = await open(recorded);
    const view = within(dialog);
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2025-08-01');
    await user.click(view.getByRole('button', { name: 'Save changes' }));
    expect(await view.findByRole('alert')).toHaveTextContent(
      'A later transaction on Jul 1, 2025 spends these coins',
    );
    expect(onSaved).not.toHaveBeenCalled();
    expect(correct.mock.calls[0][2]).toMatchObject({ occurredAt: '2025-08-01T00:00:00.000Z' });
    expect(correct.mock.calls[0][2]).not.toHaveProperty('orderWithinTimestamp');
  });

  it('transactions-05 a sale the server finds larger than the holding names the account, coin and day', async () => {
    const user = userEvent.setup();
    create.mockRejectedValueOnce(
      new AxiosError('conflict', '409', undefined, undefined, {
        status: 409,
        statusText: 'Conflict',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {
          message: 'An account does not hold enough for this trade',
          // The new sale's own id: no operation in the list has it.
          dependent: {
            operationId: `trade:${id(77)}`,
            accountId: id(11),
            instrumentId: id(1),
            occurredAt: '2025-07-01T12:00:00.000Z',
          },
        },
      }),
    );
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    await user.type(view.getByLabelText('Amount'), '0.5');
    await user.type(view.getByLabelText('Total received'), '40000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    const alert = await view.findByRole('alert');
    expect(alert).toHaveTextContent(
      'Hardware wallet does not hold enough BTC on Jul 1, 2025 for this transaction. Add the receipts that bring it there first.',
    );
    expect(alert).not.toHaveTextContent('A later transaction');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('transactions-02 a refused Save moves the keyboard to the first invalid field', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    const save = view.getByRole('button', { name: 'Save transaction' });
    await user.click(save);
    expect(create).not.toHaveBeenCalled();
    const amount = view.getByLabelText('Amount');
    expect(amount).toHaveAttribute('aria-invalid', 'true');
    expect(amount).toHaveFocus();
    expect(amount).toHaveAccessibleDescription('Enter an amount greater than 0');
    // Fixed fields leave the next invalid one to receive the keyboard.
    await user.type(amount, '0.5');
    await user.click(save);
    expect(view.getByLabelText('Total paid')).toHaveFocus();
  });

  it('transactions-12 a new entry starts in the account that holds the first asset', async () => {
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: accountId === id(13) && query.instrumentId === id(1) ? '0.75' : '0',
    }));
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    expect(view.getByRole('button', { name: /BTC/, pressed: true })).toBeInTheDocument();
    expect(view.getByLabelText('Wallet or account')).toHaveValue(id(13));
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    expect(await view.findByText(/Available in Exchange: 0\.75 BTC/)).toBeInTheDocument();
  });

  it('transactions-12 a transfer starts from the account that holds the asset to another one', async () => {
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: accountId === id(12) ? '0.3' : '0',
    }));
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Transfer' }));
    expect(view.getByLabelText('From')).toHaveValue(id(12));
    expect(view.getByLabelText('To')).toHaveValue(id(11));
  });

  it('transactions-12 without a holding anywhere the first account stays the choice', async () => {
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: '0',
    }));
    const { dialog } = await open();
    expect(within(dialog).getByLabelText('Wallet or account')).toHaveValue(id(11));
  });

  it('PR-OPS-2 suggests the market value exactly, rounded down to the cent', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Income' }));
    await user.type(view.getByLabelText('Amount'), '1.005');
    await user.click(view.getByRole('button', { name: 'Use' }));
    // 1.005 × 85053.34 = 85478.6067: the cent below, never a cent more than the coins are worth.
    expect(view.getByLabelText('Value')).toHaveValue('85,478.6');
  });

  it('transactions-25 names the More and Other asset buttons by their words alone', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    const more = view.getByRole('button', { name: 'More' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    await user.click(more);
    expect(view.getByRole('button', { name: 'More' })).toHaveAttribute('aria-expanded', 'true');
    expect(view.getByRole('button', { name: 'Other asset' })).toBeInTheDocument();
  });

  it('X2 offers the market price of today and fills it in', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '0.5');
    const hint = await view.findByText(/Market today \$85,053\.34/);
    await user.click(within(hint).getByRole('button', { name: 'Use' }));
    expect(view.getByLabelText('Price per BTC')).toHaveValue('85,053.34');
    expect(view.getByLabelText('Total paid')).toHaveValue('42,526.67');
  });

  it('OPS-EDIT keeps the recorded total when only the amount changes', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open({
      ...recorded,
      quantity: '50000',
      valueUsd: '6172.5',
      value: '6172.5',
    });
    const view = within(dialog);
    // The price the record implies, not rounded to cents.
    expect(view.getByLabelText('Price per BTC')).toHaveValue('0.12345');
    await user.clear(view.getByLabelText('Amount'));
    await user.type(view.getByLabelText('Amount'), '50001');
    expect(view.getByLabelText('Total paid')).toHaveValue('6,172.5');
    await user.click(view.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(correct.mock.calls[0][2]).toMatchObject({ quantity: '50001', grossUsd: '6172.5' });
  });

  it('X2 shows a market price below a cent instead of 0', async () => {
    vi.spyOn(portfolioValuationApi, 'get').mockResolvedValue({
      assets: [{ instrumentId: id(1), priceSource: 'market', price: { value: '0.004' } }],
    } as PortfolioValuation);
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '1000');
    const hint = await view.findByText(/Market today/);
    await user.click(within(hint).getByRole('button', { name: 'Use' }));
    expect(view.getByLabelText('Price per BTC')).toHaveValue('0.004');
    expect(view.getByLabelText('Total paid')).toHaveValue('4');
  });

  // The total is sent as the cost: it is filled with the exact product of amount and price, past the
  // cent too, so the owner sees it and can edit it.
  it('fills the total with the exact product of amount and price, sub-cent places included', async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '3');
    await user.type(view.getByLabelText('Price per BTC'), '1.11');
    expect(view.getByLabelText('Total paid')).toHaveValue('3.33');
    await user.type(view.getByLabelText('Price per BTC'), '5');
    expect(view.getByLabelText('Total paid')).toHaveValue('3.345');
    await user.clear(view.getByLabelText('Amount'));
    await user.type(view.getByLabelText('Amount'), '1000');
    await user.clear(view.getByLabelText('Price per BTC'));
    await user.type(view.getByLabelText('Price per BTC'), '0.000012');
    expect(view.getByLabelText('Total paid')).toHaveValue('0.012');
    await user.clear(view.getByLabelText('Amount'));
    await user.type(view.getByLabelText('Amount'), '0.00918359');
    await user.clear(view.getByLabelText('Price per BTC'));
    await user.type(view.getByLabelText('Price per BTC'), '85053.34');
    expect(view.getByLabelText('Total paid')).toHaveValue('781.0950026906');
  });

  it('X3 adds a coin that is not among the assets together with its first buy', async () => {
    const user = userEvent.setup();
    const created = { ...asset(5, 'Toncoin', 'TON', 'crypto'), priceSource: 'manual' as const };
    const createAsset = vi.spyOn(portfolioAssetsApi, 'create').mockResolvedValue(created);
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('button', { name: 'Other asset' }));
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    expect(view.getByText('Enter the ticker: letters and digits, up to 32')).toBeInTheDocument();
    await user.type(view.getByLabelText('Ticker'), 'ton');
    await user.type(view.getByLabelText('Name (optional)'), 'Toncoin');
    await user.type(view.getByLabelText('Amount'), '10');
    await user.type(view.getByLabelText('Total paid'), '55');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(createAsset).toHaveBeenCalledWith({
      requestId: expect.any(String),
      name: 'Toncoin',
      symbol: 'TON',
      assetType: 'crypto',
    });
    expect(create.mock.calls[0][1]).toMatchObject({ instrumentId: id(5), quantity: '10' });
  });

  it('OPS-SELL-CASH says the proceeds stay in the account as cash', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    await user.click(view.getByRole('radio', { name: 'USDT' }));
    expect(
      view.getByText('The USDT received stays in Hardware wallet as cash.'),
    ).toBeInTheDocument();
    await user.type(view.getByLabelText('Amount'), '0.5');
    await user.type(view.getByLabelText('Total received'), '30000');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).toMatchObject({
      side: 'sell',
      grossUsd: '30000',
      settlementCurrency: 'USDT',
    });
  });

  it('TOKEN-HIDE does not offer the coins of tokens the wallets leave out', async () => {
    const spam = asset(7, 'Spam Token', 'SPAM1A2B', 'crypto');
    const seen = asset(8, 'Seen Token', 'SEEN', 'crypto');
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, spam, seen]);
    const address = (hidden: string[], shown: string[]) =>
      ({
        hiddenTokens: hidden.map((symbol) => ({
          symbol,
          name: symbol,
          quantity: '1',
          reason: 'dust',
        })),
        balances: shown.map((symbol) => ({ symbol, quantity: '1' })),
      }) as unknown as WalletAddress;
    // SEEN is left out by one address but held by another, so it stays an asset.
    vi.mocked(walletAddressesApi.list).mockResolvedValue([
      address(['SPAM1A2B', 'SEEN'], []),
      address([], ['SEEN']),
    ]);
    const { dialog } = await open();
    const assets = within(within(dialog).getByRole('group', { name: 'Asset' }));
    expect(assets.queryByText('SPAM1A2B')).not.toBeInTheDocument();
    expect(assets.getByText('SEEN')).toBeInTheDocument();
    expect(assets.getByText('ETH')).toBeInTheDocument();
  });

  const chips = (group: HTMLElement) =>
    within(group)
      .getAllByRole('button')
      .map((item) => item.textContent)
      .filter((text) => text !== '+ Other asset');

  it('ASSET-ORDER lists the assets by their share of the portfolio and starts with the largest', async () => {
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, dollars, tether]);
    vi.spyOn(portfolioValuationApi, 'get').mockResolvedValue({
      assets: [
        {
          instrumentId: id(1),
          priceSource: 'market',
          price: { value: '85053.34' },
          allocationPercent: '12.5',
        },
        {
          instrumentId: id(2),
          priceSource: 'market',
          price: { value: '3000' },
          allocationPercent: '80',
        },
        {
          instrumentId: id(4),
          priceSource: 'market',
          price: { value: '1' },
          allocationPercent: null,
        },
      ],
    } as PortfolioValuation);
    const { dialog } = await open();
    const group = within(dialog).getByRole('group', { name: 'Asset' });
    expect(chips(group)).toEqual(['ETH', 'BTC', 'USDT']);
    expect(within(group).getByRole('button', { name: 'ETH' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  // The balances that pick the account a new entry starts from, answered when the test says.
  const heldLater = () => {
    let answer: (most: string) => void = () => undefined;
    const answered = new Promise<string>((resolve) => {
      answer = resolve;
    });
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: accountId === (await answered) ? '2' : '0.5',
    }));
    return answer;
  };
  const account = (dialog: HTMLElement) =>
    within(dialog).getByLabelText('Wallet or account') as HTMLSelectElement;

  it('add-transaction-holder shows the form at once and then starts from the largest holder', async () => {
    const answer = heldLater();
    const { dialog } = await open();
    expect(account(dialog)).toHaveValue(id(11));
    answer(id(13));
    await waitFor(() => expect(account(dialog)).toHaveValue(id(13)));
  });

  it('add-transaction-holder keeps the account the owner chose before the balances arrive', async () => {
    const user = userEvent.setup();
    const answer = heldLater();
    const { dialog } = await open();
    await user.selectOptions(account(dialog), 'No journal');
    answer(id(13));
    // Every balance read has answered; the owner's choice still stands.
    await waitFor(async () => {
      await Promise.all(available.mock.results.map((result) => result.value));
      expect(available.mock.results.length).toBeGreaterThanOrEqual(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(account(dialog)).toHaveValue(id(12));
  });

  it('add-transaction-holder picks no account when one balance cannot be read', async () => {
    available.mockImplementation(async (accountId, query) => {
      if (accountId === id(13)) throw new Error('offline');
      return {
        accountId,
        ...query,
        journalRevision: 4,
        quantity: accountId === id(12) ? '2' : '0.5',
      };
    });
    const { dialog } = await open();
    // The unread account may hold the most, so the form keeps its first account.
    await waitFor(async () => {
      await Promise.allSettled(available.mock.results.map((result) => result.value));
      expect(available.mock.results.length).toBeGreaterThanOrEqual(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(account(dialog)).toHaveValue(id(11));
  });

  it('ASSET-ORDER keeps the order given while the valuation cannot be read', async () => {
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, tether]);
    vi.spyOn(portfolioValuationApi, 'get').mockRejectedValue(new Error('offline'));
    const { dialog } = await open();
    const group = within(dialog).getByRole('group', { name: 'Asset' });
    expect(chips(group)).toEqual(['BTC', 'ETH', 'USDT']);
  });

  it("OPS-BUY-CASH shows how much of a buy the account's cash pays", async () => {
    const user = userEvent.setup();
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, dollars, tether]);
    available.mockImplementation(async (accountId, query) => ({
      accountId,
      ...query,
      journalRevision: 4,
      quantity: query.instrumentId === id(4) ? '30000' : '0',
    }));
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    // The stablecoin is an asset to buy as well, but not with itself.
    expect(view.getByRole('button', { name: 'USDT' })).toBeInTheDocument();
    await user.click(view.getByRole('radio', { name: 'USDT' }));
    await user.type(view.getByLabelText('Amount'), '0.4');
    await user.type(view.getByLabelText('Total paid'), '40000');
    expect(
      await view.findByText(
        '30,000 USDT comes from the cash in Hardware wallet; the other 10,000 USDT is new money.',
      ),
    ).toBeInTheDocument();
    expect(available).toHaveBeenCalledWith(id(11), {
      instrumentId: id(4),
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/),
    });
    await user.clear(view.getByLabelText('Total paid'));
    await user.type(view.getByLabelText('Total paid'), '20000');
    expect(
      await view.findByText('Paid from the USDT cash in Hardware wallet.'),
    ).toBeInTheDocument();
    // A new coin is paid from the cash too; a new asset typed as the cash itself is not.
    await user.click(view.getByRole('button', { name: 'Other asset' }));
    await user.type(view.getByLabelText('Ticker'), 'usdt');
    expect(view.queryByText('Paid from the USDT cash in Hardware wallet.')).not.toBeInTheDocument();
    await user.clear(view.getByLabelText('Ticker'));
    await user.type(view.getByLabelText('Ticker'), 'TON');
    expect(
      await view.findByText('Paid from the USDT cash in Hardware wallet.'),
    ).toBeInTheDocument();
    await user.click(view.getByRole('button', { name: 'BTC' }));
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).toMatchObject({ settlementCurrency: 'USDT' });
  });

  // transactions-01: the reward and transfer commands carry no comment and their server parsers
  // refuse one, so the window offers a comment only where the command keeps it.
  it.each([
    ['Reward', true, 'More options: time'],
    ['Airdrop', true, 'More options: time'],
    ['Transfer', false, 'More options: time, fee'],
  ])(
    'transactions-01 %s offers no comment field, which its command would drop',
    async (kind, more, summary) => {
      const user = userEvent.setup();
      const { dialog } = await open();
      const view = within(dialog);
      if (more) await user.click(view.getByRole('button', { name: 'More' }));
      await user.click(view.getByRole('radio', { name: kind }));
      const options = view.getByText(summary);
      expect(options.tagName).toBe('SUMMARY');
      expect(options).not.toHaveTextContent(/comment/i);
      await user.click(options);
      expect(view.queryByLabelText('Comment')).not.toBeInTheDocument();
    },
  );

  it.each([
    ['Buy', false, 'More options: time, fee, comment'],
    ['Income', false, 'More options: time, comment'],
    ['Fee', true, 'More options: time, comment'],
  ])(
    'transactions-01 %s keeps the comment field, which its command sends',
    async (kind, more, summary) => {
      const user = userEvent.setup();
      const { dialog } = await open();
      const view = within(dialog);
      if (more) await user.click(view.getByRole('button', { name: 'More' }));
      await user.click(view.getByRole('radio', { name: kind }));
      await user.click(view.getByText(summary));
      expect(view.getByLabelText('Comment')).toBeVisible();
    },
  );

  // Characterization of branches no other test reached before the window was split up.
  const openLoading = () => {
    render(
      <MemoryRouter>
        <AddTransactionDialog onClose={vi.fn()} onSaved={vi.fn()} />
      </MemoryRouter>,
    );
    return screen.getByRole('dialog', { name: 'Add transaction' });
  };

  it('ADD-TX-LOAD says while it loads and when the assets and accounts cannot be read', async () => {
    vi.mocked(portfolioAssetsApi.listAll).mockRejectedValue(new Error('offline'));
    const view = within(openLoading());
    expect(view.getByRole('status')).toHaveTextContent('Loading your assets and accounts…');
    expect(
      await view.findByText(
        'Could not load your assets and accounts. Close this window and try again.',
      ),
    ).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Save transaction' })).toBeDisabled();
  });

  it('ADD-TX-LOAD asks for a wallet first when no account keeps a journal', async () => {
    vi.mocked(accountingApi.listAccounts).mockResolvedValue({ items: [], nextCursor: null });
    const view = within(openLoading());
    await waitFor(() =>
      expect(view.getByRole('status')).toHaveTextContent(
        'Add a wallet first on the Wallets page, or an asset with a balance on the Portfolio page.',
      ),
    );
    expect(view.getByRole('link', { name: 'Wallets' })).toHaveAttribute('href', '/wallets');
    expect(view.getByRole('button', { name: 'Save transaction' })).toBeDisabled();
  });

  it('ADD-TX-LOAD asks for an asset first when there is none to trade', async () => {
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([dollars]);
    const view = within(openLoading());
    await waitFor(() =>
      expect(view.getByRole('status')).toHaveTextContent(
        'Add an asset first on the Portfolio page, then record its trades.',
      ),
    );
    expect(view.getByRole('button', { name: 'Save transaction' })).toBeDisabled();
  });

  it('ADD-TX-LOAD Convert waits for the assets and accounts as well', async () => {
    const user = userEvent.setup();
    vi.mocked(portfolioAssetsApi.listAll).mockReturnValue(new Promise(() => undefined));
    const view = within(openLoading());
    await user.click(view.getByRole('button', { name: 'More' }));
    await user.click(view.getByRole('radio', { name: 'Convert' }));
    expect(view.getByRole('status')).toHaveTextContent('Loading your assets and accounts…');
  });

  it('ADD-TX-RATE asks for the rate paid when the Bank of Russia rate cannot be read', async () => {
    const user = userEvent.setup();
    rates.mockRejectedValue(new Error('offline'));
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'RUB' }));
    expect(
      await view.findByText(
        /No Bank of Russia rate is stored for this date; enter the rate you paid/,
      ),
    ).toBeInTheDocument();
    expect(view.getByLabelText('Exchange rate')).toHaveValue('');
  });

  it("ADD-TX-RATE swaps the owner's rate back for the Bank of Russia rate", async () => {
    const user = userEvent.setup();
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'RUB' }));
    const rate = view.getByLabelText('Exchange rate');
    expect(await view.findByDisplayValue('78.5')).toBe(rate);
    // The market price of today in the currency paid, at the rate shown.
    expect(view.getByText(/^Market today .+ RUB/)).toBeInTheDocument();
    await user.clear(rate);
    await user.type(rate, '80');
    expect(view.getByText(/Your rate is used for this transaction/)).toBeInTheDocument();
    await user.click(view.getByRole('button', { name: 'Use Bank of Russia rate 78.5' }));
    expect(rate).toHaveValue('78.5');
    expect(view.getByText(/filled in automatically/)).toBeInTheDocument();
  });

  it('ADD-TX-BALANCE shows no balance or cash that cannot be read', async () => {
    const user = userEvent.setup();
    available.mockRejectedValue(new Error('offline'));
    const { dialog } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '0.01');
    await user.type(view.getByLabelText('Total paid'), '1000');
    await waitFor(() =>
      expect(available).toHaveBeenCalledWith(
        id(11),
        expect.objectContaining({ instrumentId: id(3) }),
      ),
    );
    expect(view.queryByText(/cash in Hardware wallet/)).not.toBeInTheDocument();
    const asked = available.mock.calls.length;
    await user.click(view.getByRole('radio', { name: 'Sell' }));
    await waitFor(() => expect(available.mock.calls.length).toBeGreaterThan(asked));
    await waitFor(() =>
      expect(view.queryByText(/Checking what Hardware wallet holds/)).not.toBeInTheDocument(),
    );
    expect(view.queryByText(/Available in/)).not.toBeInTheDocument();
  });

  it('ADD-TX-MORE an asset chosen under More assets becomes a chip', async () => {
    const user = userEvent.setup();
    const coins = [3, 4, 5, 6, 7, 8, 9].map((n) => asset(20 + n, `Coin ${n}`, `C${n}`, 'crypto'));
    vi.mocked(portfolioAssetsApi.listAll).mockResolvedValue([bitcoin, ether, ...coins]);
    const { dialog } = await open();
    const view = within(dialog);
    expect(view.queryByRole('button', { name: 'C9' })).not.toBeInTheDocument();
    await user.selectOptions(view.getByRole('combobox', { name: 'More assets' }), 'C9 · Coin 9');
    expect(view.getByRole('button', { name: 'C9' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('ADD-TX-TRANSFER moves coins from the account chosen as From', async () => {
    const user = userEvent.setup();
    const move = vi.spyOn(ownedTransfersApi, 'create').mockResolvedValue({} as TransferReceipt);
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Transfer' }));
    await user.selectOptions(view.getByLabelText('From'), 'Exchange');
    expect(view.getByLabelText('From')).toHaveValue(id(13));
    await user.selectOptions(view.getByLabelText('To'), 'Hardware wallet');
    await user.type(view.getByLabelText('Amount'), '0.5');
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(move).toHaveBeenCalledWith(
      expect.objectContaining({ fromAccountId: id(13), toAccountId: id(11) }),
    );
  });

  it('ADD-TX-TRANSFER needs a second account', async () => {
    const user = userEvent.setup();
    vi.mocked(accountingApi.listAccounts).mockResolvedValue({
      items: [
        {
          id: id(11),
          name: 'Hardware wallet',
          kind: null,
          currentRevision: 0,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
      ],
      nextCursor: null,
    });
    const { dialog } = await open();
    const view = within(dialog);
    await user.click(view.getByRole('radio', { name: 'Transfer' }));
    expect(
      view.getByText('Add a second wallet or account to move coins between them.'),
    ).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Save transaction' })).toBeDisabled();
  });

  it('ADD-TX-TIME a typed time becomes the instant of the trade', async () => {
    const user = userEvent.setup();
    const { dialog, onSaved } = await open();
    const view = within(dialog);
    await user.type(view.getByLabelText('Amount'), '0.01');
    await user.type(view.getByLabelText('Total paid'), '1000');
    await user.clear(view.getByLabelText('Date'));
    await user.type(view.getByLabelText('Date'), '2025-06-08');
    await user.click(view.getByText('More options: time, fee, comment'));
    await user.type(view.getByLabelText('Time, UTC (optional)'), '14:30');
    await user.tab();
    await user.click(view.getByRole('button', { name: 'Save transaction' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(create.mock.calls[0][1]).toMatchObject({ occurredAt: '2025-06-08T14:30:00.000Z' });
  });
});

describe('ASSET-CHIPS which assets become chips', () => {
  const many = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => asset(n, `Coin ${n}`, `C${n}`, 'crypto'));

  it('shows every asset while there are few', () => {
    expect(splitAssets(many.slice(0, 6), many[0].id, new Map())).toEqual({
      shown: many.slice(0, 6),
      more: [],
    });
  });

  it('puts assets with a market price first and the unpriced ones behind the list', () => {
    const priced = new Map([[many[7].id, '1']]);
    const { shown, more } = splitAssets(many, many[7].id, priced);
    expect(shown.map((item) => item.symbol)).toEqual(['C8', 'C1', 'C2', 'C3', 'C4', 'C5']);
    expect(more.map((item) => item.symbol)).toEqual(['C6', 'C7']);
  });

  it('orders by allocation and keeps held assets among the chips', () => {
    const share = new Map([
      [many[5].id, 10],
      [many[7].id, 60],
    ]);
    const ordered = byAllocation(many, share);
    expect(ordered.map((item) => item.symbol).slice(0, 3)).toEqual(['C8', 'C6', 'C1']);
    const { shown, more } = splitAssets(ordered, ordered[0].id, new Map(), share);
    expect(shown.map((item) => item.symbol)).toEqual(['C8', 'C6', 'C1', 'C2', 'C3', 'C4']);
    expect(more.map((item) => item.symbol)).toEqual(['C5', 'C7']);
  });

  it('always shows the chosen asset', () => {
    const { shown, more } = splitAssets(many, many[6].id, new Map());
    expect(shown.map((item) => item.symbol)).toEqual(['C1', 'C2', 'C3', 'C4', 'C5', 'C7']);
    expect(more.map((item) => item.symbol)).toEqual(['C6', 'C8']);
  });
});
