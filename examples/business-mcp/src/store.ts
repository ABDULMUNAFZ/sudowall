// The simulated back office behind the example business server: a fixed set of orders and
// customers, and an outbox that records every refund and email instead of performing it.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

export interface Order {
  id: string;
  customer: string;
  email: string;
  item: string;
  total: string;
  currency: 'USD';
  status: 'delivered' | 'shipped';
}

export const ORDERS: readonly Order[] = [
  {
    id: 'A-1001',
    customer: 'Maya Chen',
    email: 'maya.chen@example.com',
    item: 'Stoneware mug, set of 2',
    total: '25.00',
    currency: 'USD',
    status: 'delivered',
  },
  {
    id: 'A-1002',
    customer: 'Luis Ortega',
    email: 'luis.ortega@example.net',
    item: 'Walnut desk organiser',
    total: '89.00',
    currency: 'USD',
    status: 'shipped',
  },
  {
    id: 'A-1003',
    customer: 'Aisha Bello',
    email: 'aisha.bello@example.org',
    item: 'Linen apron',
    total: '32.50',
    currency: 'USD',
    status: 'delivered',
  },
];

/** One action the server would have performed in a real back office. */
export type OutboxEntry =
  | { kind: 'refund'; orderId: string; amount: string; currency: string; reason: string }
  | { kind: 'email'; to: string; subject: string; bytes: number };

const DECIMAL = /^\d{1,12}(\.\d{1,2})?$/;
const EMAIL = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[A-Za-z]{2,}$/;

export function findOrder(id: string): Order | undefined {
  return ORDERS.find((o) => o.id === id.trim().toUpperCase());
}

/** Input checks only; deciding whether an action is wise is the gate's job, not this server's. */
export function checkRefund(orderId: string, amount: string, currency: string): string | undefined {
  if (findOrder(orderId) === undefined) return `no order ${orderId}`;
  if (!DECIMAL.test(amount)) return 'amount must be a decimal string such as "25.00"';
  if (!/^[A-Z]{3}$/.test(currency)) return 'currency must be a three-letter code such as USD';
  return undefined;
}

export function checkEmail(to: string): string | undefined {
  return EMAIL.test(to) ? undefined : `not an email address: ${to}`;
}

/** Appends to the outbox file (JSON lines) when one is configured. */
export function record(path: string | undefined, entry: OutboxEntry): void {
  if (path !== undefined && path !== '') appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

export function readOutbox(path: string): OutboxEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as OutboxEntry);
}
