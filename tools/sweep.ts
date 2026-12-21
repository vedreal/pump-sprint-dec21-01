// Parameter sweep in one process: load the kit dev dataset once, simulate many
// parameter sets on the full 24h dev window and on its first 6 hours.
//   node tools/sweep.ts <kit dir> '<json array of param overrides>'

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';

const kit = process.argv[2];
const sets = JSON.parse(process.argv[3] ?? '[{}]') as Partial<Params>[];
const sim = await import(`${kit}/baselines/pilot/momentum/tools/sim.ts`);
const ds = sim.loadDataset(kit);
const hello = sim.makeHello(sim.phaseSeed('pump-sprint-dec21', 'dev', ds.sha256));
const slots = ds.batches.map((b: { slot: number }) => b.slot);
const lo = Math.min(...slots);
const span = Math.max(...slots) - lo;
const q0 = { ...ds, batches: ds.batches.filter((b: { slot: number }) => b.slot < lo + span / 4), endSlot: lo + Math.floor(span / 4) };
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(4);

for (const over of sets) {
  const params = { ...DEFAULT_PARAMS, ...over };
  const parts: string[] = [];
  for (const [label, dataset] of [['24h', ds], ['6h', q0]] as const) {
    const r = sim.simulate(dataset, hello, createStrategy(params));
    const wins = r.trips.filter((t: { pnl: bigint }) => t.pnl > 0n).length;
    const tripCoins = new Set(r.trips.map((t: { mint: string }) => t.mint)).size;
    parts.push(`${label} net ${sol(r.netPnl)} trips ${r.trips.length} coins ${tripCoins} wins ${wins} dd ${r.maxDrawdown.toFixed(3)} rej ${r.rejected}`);
  }
  console.log(JSON.stringify(over), '=>', parts.join(' | '));
}

// Quarter validation with --quarters: orders suppressed before each quarter start
// (tapes still build), so each 6h slice approximates a fresh final window.
if (process.argv.includes('--quarters')) {
  for (const over of sets) {
    const params = { ...DEFAULT_PARAMS, ...over };
    const parts: string[] = [];
    for (let q = 0; q < 4; q++) {
      const start = lo + (span * q) / 4;
      const end = lo + (span * (q + 1)) / 4;
      const dataset = { ...ds, batches: ds.batches.filter((b: { slot: number }) => b.slot < end), endSlot: Math.floor(end) };
      const inner = createStrategy(params);
      const bot = {
        onBatch(state: never, batch: { slot: number }) {
          const orders = inner.onBatch(state, batch as never) ?? [];
          return batch.slot >= start ? orders : [];
        },
      };
      const r = sim.simulate(dataset, hello, bot);
      const tripCoins = new Set(r.trips.map((t: { mint: string }) => t.mint)).size;
      parts.push(`q${q} net ${sol(r.netPnl)} trips ${r.trips.length} coins ${tripCoins} dd ${r.maxDrawdown.toFixed(3)}`);
    }
    console.log('quarters', JSON.stringify(over), '=>', parts.join(' | '));
  }
}
