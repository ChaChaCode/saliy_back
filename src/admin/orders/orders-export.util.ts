import { Workbook } from 'exceljs';

const orderStatusLabels: Record<string, string> = {
  PENDING: 'Ожидает оплаты', AWAITING_PREORDER: 'Оплачен, ожидает поступления',
  PAYMENT_FAILED: 'Ошибка оплаты', CONFIRMED: 'Подтверждён', PROCESSING: 'В обработке',
  SHIPPED: 'Отправлен', DELIVERED: 'Доставлен', CANCELLED: 'Отменён', REFUNDED: 'Возвращён',
};

export function exportOrderStatus(status: string): string {
  return orderStatusLabels[status] || status;
}

const moscowClock = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function formatExportMoscowDate(value: Date | string | null | undefined): [string, string] {
  if (value == null || value === '') return ['', ''];
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return ['', ''];
  const parts = Object.fromEntries(moscowClock.formatToParts(date).map(part => [part.type, part.value]));
  return [`${parts.day}.${parts.month}.${parts.year}`, `${parts.hour}:${parts.minute}`];
}

const dateColumns = new Set(['Дата', 'Дата проверки СДЭК', 'Дата статуса СДЭК']);
const timeColumns = new Set(['Время (МСК)', 'Время проверки СДЭК (МСК)', 'Время статуса СДЭК (МСК)']);

const moneyDisplay = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ExcelJS has no font-rendering AutoFit. Store conservative widths in the file
// itself, accounting for Calibri's narrow/wide characters and the filter button.
function textWidth(text: string): number {
  return Math.max(0, ...text.split(/\r?\n/).map(line => Array.from(line).reduce((sum, char) => {
    if (/[MWmw@#%&ЖШЩЮФЫДжшщюфыд]/u.test(char)) return sum + 1.5;
    if (/[ilI|.,:;!'\s]/u.test(char)) return sum + 0.6;
    if (/[A-ZА-ЯЁ]/u.test(char)) return sum + 1.15;
    if (char.codePointAt(0)! >= 0x2e80) return sum + 2;
    return sum + 1;
  }, 0)));
}

function columnWidth(title: string, index: number, rows: Array<Array<string | number>>): number {
  let width = textWidth(title) * 1.1 + 4;
  for (const row of rows) {
    const value = row[index];
    const display = title === 'Сумма' && typeof value === 'number' ? moneyDisplay.format(value) : String(value ?? '');
    width = Math.max(width, textWidth(display) + 3);
  }
  return Math.min(255, Math.max(10, Math.ceil(width * 10) / 10));
}

/** XLSX string cells preserve phone numbers, order IDs and long tracking numbers. */
export async function createOrdersXlsx(
  header: string[],
  rows: Array<Array<string | number>>,
  readyOnly: boolean,
): Promise<Buffer> {
  const workbook = new Workbook();
  workbook.creator = 'SALIY';
  const sheet = workbook.addWorksheet(readyOnly ? 'СДЭК к печати' : 'Все заказы', {
    views: [{ state: 'frozen', ySplit: 1 }],
    properties: { defaultRowHeight: 15 },
  });
  sheet.columns = header.map((title, index) => ({
    header: title, width: columnWidth(title, index, rows),
    style: { font: { name: 'Calibri', size: 11 }, alignment: { vertical: 'top', wrapText: true } },
  }));
  for (const values of rows) {
    const row = sheet.addRow(values);
    row.eachCell({ includeEmpty: true }, (cell, column) => {
      if (typeof cell.value === 'string') cell.numFmt = '@';
      const title = header[column - 1];
      if (dateColumns.has(title) && cell.value) {
        const [day, month, year] = String(cell.value).split('.').map(Number);
        cell.value = new Date(Date.UTC(year, month - 1, day));
        cell.numFmt = 'dd.mm.yyyy';
      } else if (timeColumns.has(title) && cell.value) {
        const [hour, minute] = String(cell.value).split(':').map(Number);
        cell.value = (hour * 60 + minute) / 1440;
        cell.numFmt = 'hh:mm';
      } else if (title === 'Сумма') cell.numFmt = '#,##0.00';
    });
  }
  const heading = sheet.getRow(1);
  heading.eachCell(cell => {
    cell.font = { name: 'Calibri', size: 11, bold: true };
    cell.alignment = { horizontal: 'left', vertical: 'middle' };
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: header.length } };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
