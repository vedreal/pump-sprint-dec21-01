// Diagnose which sleeve trades: wrap the strategy, record every buy order's stake,
// then join with sim round trips. Usage: node tools/diag.ts <kit dir> '<params json>'

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';

const kit = process.argv[2];
const over = JSON.parse(process.argv[3] ?? '{}') as Partial<Params>;
const params = { ...DEFAULT_PARAMS, ...over };
const sim = await import(`${kit}/baselines/pilot/momentum/tools/sim.ts`);
const ds = sim.loadDataset(kit);
const hello = sim.makeHello(sim.phaseSeed('pump-sprint-dec21', 'dev', ds.sha256));
const slots = ds.batches.map((b: { slot: number }) => b.slot);
const lo = Math.min(...slots);
const span = Math.max(...slots) - lo;
const q0 = { ...ds, batches: ds.batches.filter((b: { slot: number }) => b.slot < lo + span / 4), endSlot: lo + Math.floor(span / 4) };

for (const [label, dataset] of [['24h', ds], ['6h', q0]] as const) {
  const inner = createStrategy(params);
  const buys: { slot: number; mint: string; stake: number }[] = [];
  const bot = {
    onBatch(state: never, batch: { slot: number }) {
      const orders = inner.onBatch(state, batch as never) ?? [];
      for (const o of orders) {
        if (o.side === 'buy') buys.push({ slot: batch.slot, mint: o.mint, stake: Number(o.quote_lamports) / 1e9 });
      }
      return orders;
    },
  };
  const r = sim.simulate(dataset, hello, bot);
  console.log(label, 'net', (Number(r.netPnl) / 1e9).toFixed(4), 'buys', buys.length, 'trips', r.trips.length);
  const byStake = new Map<string, number>();
  for (const b of buys) {
    const k = b.stake <= 0.035 ? 'filler<=0.035' : b.stake <= 0.2 ? 'small' : 'main/completion';
    byStake.set(k, (byStake.get(k) ?? 0) + 1);
  }
  console.log(' buy stakes', [...byStake.entries()]);
  for (const t of r.trips) {
    const b = buys.find((x) => x.mint === t.mint && Math.abs(x.slot - t.open) < 5);
    console.log(' ', t.mint.slice(0, 8), 'open+', t.open - lo, 'hold', t.close - t.open, 'stake', b?.stake.toFixed(3), 'pnl', (Number(t.pnl) / 1e9).toFixed(4));
  }
}
