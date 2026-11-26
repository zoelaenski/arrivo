import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Hosted Gloam MCP server. It only reads and plans (never signs), which is all
// Arrivo needs as the PAYEE: price an invoice, then verify the payer's payment.
const GLOAM_MCP_URL = process.env.GLOAM_MCP_URL ?? 'https://www.gloam.trade/mcp';

async function callTool(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: 'arrivo', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(GLOAM_MCP_URL)));
  try {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { type: string; text?: string }[])?.find(
      (c) => c.type === 'text'
    )?.text;
    if (res.isError) throw new Error(text ?? `${name} failed`);
    return JSON.parse(text ?? '{}');
  } finally {
    await client.close();
  }
}

// Step 1: price an invoice in private USDC on Base.
export async function createBaseRequirements(opts: {
  amountUsdc: string | number;
  resource: string;
  payTo?: string | null;
}) {
  const out = await callTool('gloam_payment_requirements', {
    amount: String(opts.amountUsdc),
    resource: opts.resource,
    network: 'base-mainnet',
    ...(opts.payTo ? { payTo: opts.payTo } : {}),
  });
  if (!out.encoded) throw new Error('Gloam returned no requirements');
  return out as { encoded: string; requirements: unknown };
}

// Step 2: verify a payment credential against the stored requirements.
export async function verifyBasePayment(opts: {
  payment: string;
  requirements: string;
}) {
  return callTool('gloam_verify_payment', {
    payment: opts.payment,
    requirements: opts.requirements,
  });
}
