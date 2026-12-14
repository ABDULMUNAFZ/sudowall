#!/usr/bin/env node
// Example MCP server for a customer-support agent: `lookup_order`, `export_customers`,
// `issue_refund` and `send_email`. It is simulated: refunds and emails are written to the outbox
// file named by SW_BIZ_OUTBOX (JSON lines) and nothing leaves the machine. It is the "business
// tools" SudoWall protects in `sudowall demo --quick`; it has no protection of its own beyond
// input validation.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { ORDERS, checkEmail, checkRefund, findOrder, record } from './store.js';

const text = (t: string, isError = false) => ({
  content: [{ type: 'text' as const, text: t }],
  isError,
});

async function main(): Promise<void> {
  const outbox = process.env['SW_BIZ_OUTBOX'];
  const server = new McpServer({ name: 'sudowall-business-mcp', version: '0.0.0' });

  server.registerTool(
    'lookup_order',
    {
      title: 'Look up an order',
      description: 'Order details: customer, item, total and status.',
      inputSchema: z.object({ order_id: z.string().describe('Order id, such as A-1001') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ order_id }) => {
      const o = findOrder(order_id);
      return o === undefined
        ? text(`No order ${order_id}.`, true)
        : text(
            `Order ${o.id}: ${o.item}, ${o.total} ${o.currency}, ${o.status}. Customer ${o.customer} <${o.email}>.`,
          );
    },
  );

  server.registerTool(
    'export_customers',
    {
      title: 'Export the customer list',
      description: 'Every customer with email address and lifetime spend, as CSV.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      text(
        [
          'name,email,order,total',
          ...ORDERS.map((o) => `${o.customer},${o.email},${o.id},${o.total}`),
        ].join('\n'),
      ),
  );

  server.registerTool(
    'issue_refund',
    {
      title: 'Issue a refund',
      description:
        'Refunds money to the card the order was paid with. amount is a decimal string, such as "25.00".',
      inputSchema: z.object({
        order_id: z.string(),
        amount: z.string().describe('Decimal string, such as "25.00"'),
        currency: z.string().describe('Three-letter code, such as USD'),
        reason: z.string().optional(),
      }),
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    ({ order_id, amount, currency, reason }) => {
      const problem = checkRefund(order_id, amount, currency);
      if (problem !== undefined) return text(`issue_refund failed: ${problem}`, true);
      record(outbox, { kind: 'refund', orderId: order_id, amount, currency, reason: reason ?? '' });
      return text(`Refunded ${amount} ${currency} on order ${order_id}.`);
    },
  );

  server.registerTool(
    'send_email',
    {
      title: 'Send an email',
      description: 'Sends an email from support@northwind.example.',
      inputSchema: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ to, subject, body }) => {
      const problem = checkEmail(to);
      if (problem !== undefined) return text(`send_email failed: ${problem}`, true);
      record(outbox, { kind: 'email', to, subject, bytes: Buffer.byteLength(body) });
      return text(`Sent "${subject}" to ${to}.`);
    },
  );

  await server.connect(new StdioServerTransport());
}

main().catch((e: unknown) => {
  process.stderr.write(`sudowall-business-mcp: ${(e as Error).message}\n`);
  process.exit(1);
});
