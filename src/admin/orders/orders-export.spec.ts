import { Workbook, ValueType } from 'exceljs';
import { createOrdersXlsx, formatExportMoscowDate } from './orders-export.util';
import { AdminOrdersService } from './admin-orders.service';

describe('Order spreadsheet exports', () => {
  it('splits all export timestamps into Moscow calendar date and 24-hour time', () => {
    expect(formatExportMoscowDate('2026-12-07T12:43:01.669Z')).toEqual(['07.12.2026', '15:43']);
    expect(formatExportMoscowDate('2020-11-10T15:31:00Z')).toEqual(['10.11.2020', '18:31']);
    expect(formatExportMoscowDate('2026-12-31T21:00:00Z')).toEqual(['01.01.2027', '00:00']);
    expect(formatExportMoscowDate(null)).toEqual(['', '']);
    expect(formatExportMoscowDate('')).toEqual(['', '']);
  });

  it('writes real Excel dates and time cells with the requested display formats', async () => {
    const file = await createOrdersXlsx(['Дата', 'Время (МСК)', 'Дата проверки СДЭК', 'Время проверки СДЭК (МСК)'],
      [['10.11.2020', '18:31', '', '']], false);
    const workbook = new Workbook();
    await workbook.xlsx.load(file as any);
    const sheet = workbook.worksheets[0];
    expect(sheet.getCell('A2').value).toEqual(new Date('2020-11-10T00:00:00Z'));
    expect(sheet.getCell('A2').numFmt).toBe('dd.mm.yyyy');
    expect(sheet.getCell('B2').value).toEqual(new Date('1899-12-30T18:31:00Z'));
    expect(sheet.getCell('B2').numFmt).toBe('hh:mm');
    expect(sheet.getCell('C2').text).toBe('');
    expect(sheet.getCell('D2').text).toBe('');
  });
  it('creates a readable XLSX with text identifiers and numeric amounts', async () => {
    const header = Array.from({length: 20}, (_, i) => `Column ${i + 1}`);
    const row: Array<string | number> = Array(20).fill('');
    row[0] = 'SALIY0001'; row[2] = '=1+1'; row[4] = '+79991234567';
    row[7] = 2; row[8] = 19900; row[14] = '000012345678901234567890';
    const file = await createOrdersXlsx(header, [row], false);
    expect(file.subarray(0, 2).toString()).toBe('PK');
    const workbook = new Workbook();
    await workbook.xlsx.load(file as any);
    const sheet = workbook.worksheets[0];
    expect(sheet.name).toBe('Все заказы');
    expect(sheet.rowCount).toBe(2);
    expect(sheet.columnCount).toBe(20);
    expect(sheet.getCell('C2').value).toBe('=1+1');
    expect(sheet.getCell('C2').type).toBe(ValueType.String);
    expect(sheet.getCell('E2').value).toBe('+79991234567');
    expect(sheet.getCell('O2').value).toBe('000012345678901234567890');
    expect(sheet.getCell('O2').numFmt).toBe('@');
    expect(sheet.getCell('I2').value).toBe(19900);
    expect(sheet.getCell('I2').type).toBe(ValueType.Number);
    expect(sheet.views[0]).toMatchObject({state: 'frozen', ySplit: 1});
    expect(sheet.autoFilter).toBeDefined();
  });

  it('produces a valid header-only workbook when no invoices qualify', async () => {
    const file = await createOrdersXlsx(['Номер заказа', 'Трек'], [], true);
    const workbook = new Workbook();
    await workbook.xlsx.load(file as any);
    expect(workbook.worksheets[0].name).toBe('СДЭК к печати');
    expect(workbook.worksheets[0].rowCount).toBe(1);
    expect(workbook.worksheets[0].getCell('A1').value).toBe('Номер заказа');
  });

  it('keeps the same order selection in CSV and XLSX, including postal orders in the full export', async () => {
    const orders = ['STANDARD', 'CDEK_PICKUP'].map((deliveryType, index) => ({
      orderNumber: `SALIY${index}`, createdAt: new Date('2026-12-07T10:00:00Z'), firstName: 'Имя', lastName: 'Фамилия',
      email: 'buyer@example.com', phone: '+79991234567', status: 'CONFIRMED', isPaid: true, deliveryType,
      total: 19900, currency: 'RUB', paymentMethod: 'BANK_TRANSFER',
      items: [{name: 'JACKET', size: 'M', quantity: 1}],
    }));
    const delivery = {verifyDispatch: jest.fn().mockImplementation(order => Promise.resolve({
      allowed: order.deliveryType === 'CDEK_PICKUP', cdekNumber: '000123', reason: 'checked', checkedAt: '2026-12-07T10:00:00Z',
    }))};
    const service = new AdminOrdersService({} as any, {} as any, delivery as any, {} as any);
    const find = jest.spyOn(service, 'findAll').mockResolvedValue({orders, pagination: {}} as any);
    const csv = await service.exportToCsv({isPaid: true});
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('STANDARD');
    const full = new Workbook();
    await full.xlsx.load(await service.exportToXlsx({isPaid: true}) as any);
    expect(full.worksheets[0].rowCount).toBe(3);
    expect(full.worksheets[0].getCell('G1').value).toBe('Статус заказа');
    expect(full.worksheets[0].getCell('G2').value).toBe('Подтверждён');
    expect(full.worksheets[0].getCell('Q1').value).toBe('Комментарий');
    expect(full.worksheets[0].getCell('M2').value).toBe('STANDARD');
    expect(full.worksheets[0].getCell('B2').value).toEqual(new Date('2026-12-07T00:00:00Z'));
    expect(full.worksheets[0].getCell('C2').value).toEqual(new Date('1899-12-30T13:00:00Z'));
    expect(csv).toContain('"07.12.2026";"13:00"');
    expect(csv).not.toContain('2026-12-07T10:00:00Z');
    const ready = new Workbook();
    await ready.xlsx.load(await service.exportToXlsx({}, true) as any);
    expect(ready.worksheets[0].rowCount).toBe(2);
    expect(ready.worksheets[0].getCell('A2').value).toBe('SALIY1');
    expect(ready.worksheets[0].getCell('M2').value).toBe('CDEK_PICKUP');
    expect(find).toHaveBeenCalledWith({isPaid: true, limit: 10000, page: 1});
  });
});
