import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { PrismaService } from '../prisma/prisma.service';
import {
  telegramApiBase,
  TELEGRAM_TIMEOUT_MS,
} from '../common/utils/telegram-api';

/** Session advisory locks work across PM2 workers without holding a DB transaction. */
@Injectable()
export class PaymentMonitorService implements OnModuleDestroy {
  private readonly logger = new Logger(PaymentMonitorService.name);
  private readonly running = new Set<string>();
  private readonly pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
  });

  constructor(private readonly prisma: PrismaService) {
    this.pool.on('error', () =>
      this.logger.error('Соединение проверки платежей потеряно'),
    );
  }

  async runExclusive<T>(
    key: string,
    action: () => Promise<T>,
  ): Promise<T | undefined> {
    if (this.running.has(key)) return;
    this.running.add(key);
    let client: PoolClient | undefined;
    let acquired = false;
    let connectionFailed = false;
    try {
      client = await this.pool.connect();
      const onError = () => {
        connectionFailed = true;
      };
      client.on('error', onError);
      try {
        const result = await client.query(
          'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
          [key],
        );
        acquired = result.rows[0]?.acquired === true;
        if (!acquired) return;
        return await action();
      } finally {
        if (acquired && !connectionFailed) {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtext($1))', [
              key,
            ]);
          } catch {
            connectionFailed = true;
          }
        }
        client.removeListener('error', onError);
      }
    } finally {
      client?.release(connectionFailed);
      this.running.delete(key);
    }
  }

  /** Persist successful delivery; failed alerts are retried by the next cron tick. */
  async notifyStockIssue(orderNumber: string): Promise<void> {
    try {
      await this.runExclusive(
        `payment-stock-alert:${orderNumber}`,
        async () => {
          const key = `payment_stock_alert:${orderNumber}`;
          const sent = await this.prisma.setting.findUnique({ where: { key } });
          if (sent?.value === 'sent') return;
          const order = await this.prisma.order.findUnique({
            where: { orderNumber },
          });
          if (
            !order?.isPaid ||
            !order.inventoryReleased ||
            order.status !== 'PROCESSING'
          )
            return;
          const token = process.env.TELEGRAM_BOT_TOKEN;
          const chatId =
            process.env.TELEGRAM_PAYMENT_ALERT_CHAT_ID ||
            process.env.TELEGRAM_CHANNEL_ID;
          if (!token || !chatId) {
            this.logger.warn(
              `Не настроен Telegram для уведомления о резерве ${orderNumber}`,
            );
            return;
          }
          const response = await fetch(
            `${telegramApiBase()}/bot${token}/sendMessage`,
            {
              method: 'POST',
              signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                text: `Оплата получена, но резерв не восстановлен. Заказ #${orderNumber}.\n${order.cancelReason ?? ''}\nПроверьте наличие. В админке можно повторить создание накладной СДЭК либо оформить возврат.`,
              }),
            },
          );
          const result = await response.json();
          if (!response.ok || result.ok !== true)
            throw new Error('Telegram отклонил уведомление');
          await this.prisma.setting.upsert({
            where: { key },
            create: { key, value: 'sent' },
            update: { value: 'sent' },
          });
        },
      );
    } catch {
      this.logger.warn(
        `Не удалось уведомить менеджера о резерве ${orderNumber}; повторим проверку`,
      );
    }
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}
