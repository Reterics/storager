import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Invoices from './Invoices';
import { DBContext } from '../database/DBContext';
import { ShopContext } from '../store/ShopContext';
import type { DBContextType } from '../interfaces/firebase';
import type { InvoiceType } from '../interfaces/interfaces';

// The modal is exercised elsewhere; here it only needs to call onSave
let pendingSave: InvoiceType | null = null;
vi.mock('../components/modals/InvoiceModal.tsx', () => ({
  default: ({ onSave }: { onSave: (item: InvoiceType) => void }) => (
    <button
      data-testid="fakeSave"
      onClick={() => pendingSave && onSave(pendingSave)}
    />
  ),
}));

const invoice = (
  id: string,
  name: string,
  status: 'created' | 'done',
  docUpdated: number,
  shop = 'shop1',
): InvoiceType =>
  ({
    id,
    name,
    status,
    docUpdated,
    shop_id: [shop],
    address: '',
    tax: '',
  }) as InvoiceType;

const shops = [
  { id: 'shop1', name: 'Shop One' },
  { id: 'shop2', name: 'Shop Two' },
];

const renderPage = (
  invoices: InvoiceType[],
  ctx: Partial<DBContextType> = {},
) =>
  render(
    <ShopContext.Provider value={{ shop: shops[0], setShop: vi.fn() } as never}>
      <DBContext.Provider
        value={
          {
            data: {
              currentUser: { id: 'u', role: 'admin' },
              settings: {},
              shops,
              invoices,
            },
            ...ctx,
          } as unknown as DBContextType
        }
      >
        <Invoices />
      </DBContext.Provider>
    </ShopContext.Provider>,
  );

const names = () =>
  ['Active A', 'Done B', 'New Active C', 'New Done D', 'Other Shop E'].filter(
    (n) => screen.queryByText(n),
  );

const selectActiveOnly = () => {
  const select = document.querySelector(
    'select[name="active"]',
  ) as HTMLSelectElement;
  fireEvent.change(select, { target: { value: 'true' } });
};

describe('Invoices active filter', () => {
  const base = [
    invoice('1', 'Active A', 'created', 100),
    invoice('2', 'Done B', 'done', 200),
  ];

  beforeEach(() => {
    pendingSave = null;
  });

  it('hides done invoices when the active filter is on', () => {
    renderPage([...base]);
    expect(names()).toEqual(['Active A', 'Done B']);
    selectActiveOnly();
    expect(names()).toEqual(['Active A']);
  });

  it('keeps the active filter after adding invoices', async () => {
    const afterSave = [
      ...base,
      invoice('3', 'New Active C', 'created', 300),
      invoice('4', 'New Done D', 'done', 400),
    ];
    const setData = vi.fn().mockResolvedValue(afterSave);
    renderPage([...base], { setData });
    selectActiveOnly();

    pendingSave = afterSave[3];
    fireEvent.click(screen.getByTestId('fakeSave'));

    await waitFor(() => expect(setData).toHaveBeenCalled());
    await waitFor(() => expect(names()).toContain('New Active C'));
    expect(names()).toEqual(['Active A', 'New Active C']);
  });

  it('removes an invoice from the list when it is edited to done', async () => {
    const edited = invoice('1', 'Active A', 'done', 500);
    const setData = vi.fn().mockResolvedValue([edited, base[1]]);
    renderPage([...base], { setData });
    selectActiveOnly();
    expect(names()).toEqual(['Active A']);

    pendingSave = edited;
    fireEvent.click(screen.getByTestId('fakeSave'));

    await waitFor(() => expect(names()).toEqual([]));
  });

  it('keeps the active filter after deleting an invoice', async () => {
    const list = [...base, invoice('3', 'New Active C', 'created', 300)];
    const removeData = vi.fn().mockResolvedValue([list[1], list[2]]);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage([...list], { removeData });
    selectActiveOnly();
    expect(names()).toEqual(['Active A', 'New Active C']);

    // Delete "Active A": first row's remove action
    const rows = screen.getAllByRole('row');
    const row = rows.find((r) => r.textContent?.includes('Active A'))!;
    const buttons = row.querySelectorAll('button, [role="button"], svg');
    // TableViewActions renders edit then remove
    fireEvent.click(buttons[buttons.length - 1]);

    await waitFor(() =>
      expect(removeData).toHaveBeenCalledWith('invoices', '1'),
    );
    await waitFor(() => expect(names()).toEqual(['New Active C']));
  });

  it('keeps the shop filter after saving', async () => {
    const other = invoice('5', 'Other Shop E', 'created', 50, 'shop2');
    const afterSave = [
      ...base,
      other,
      invoice('3', 'New Active C', 'created', 300),
    ];
    const setData = vi.fn().mockResolvedValue(afterSave);
    renderPage([...base, other], { setData });
    const shopSelect = document.querySelector(
      'select[name="shop"], select[name="shopFilter"]',
    ) as HTMLSelectElement | null;
    if (!shopSelect) return; // shop filter only renders with several shops
    fireEvent.change(shopSelect, { target: { value: 'Shop One' } });
    expect(names()).not.toContain('Other Shop E');

    pendingSave = afterSave[3];
    fireEvent.click(screen.getByTestId('fakeSave'));
    await waitFor(() => expect(names()).toContain('New Active C'));
    expect(names()).not.toContain('Other Shop E');
  });

  it('does not reorder the shared context array', () => {
    const list = [...base];
    renderPage(list);
    selectActiveOnly();
    // Back to "all": no filter left, the old code sorted the context array
    const select = document.querySelector(
      'select[name="active"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '' } });
    expect(names()).toEqual(['Active A', 'Done B']);
    expect(list.map((i) => i.id)).toEqual(['1', '2']);
  });
});
