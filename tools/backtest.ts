// Offline backtest on the kit dev window using the kit's own local engine port.
//   node tools/backtest.ts <kit dir> ['{"stakeSol":0.2}'] [--quarters] [--trips]
// The kit sim module is imported from the kit path at runtime; the shipped bot
// (main.ts + strategy.ts) never imports this file.

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';

const kit = process.argv[2];
if (kit === undefined) {
  console.error('usage: node tools/backtest.ts <kit dir> [params json] [--quarters] [--trips]');
  process.exit(2);
}
const overrides = process.argv[3] !== undefined && process.argv[3].startsWith('{')
  ? (JSON.parse(process.argv[3]) as Partial<Params>)
  : {};
const params = { ...DEFAULT_PARAMS, ...overrides };

const sim = await import(`${kit}/baselines/pilot/momentum/tools/sim.ts`);
const ds = sim.loadDataset(kit);
const hello = sim.makeHello(sim.phaseSeed('pump-sprint-dec21', 'dev', ds.sha256));
const sol = (x: bigint) => (Number(x) / 1e9).toFixed(6);

function report(label: string, dataset: unknown): void {
  const r = sim.simulate(dataset, hello, createStrategy(params));
  const wins = r.trips.filter((t: { pnl: bigint }) => t.pnl > 0n).length;
  const tripCoins = new Set(r.trips.map((t: { mint: string }) => t.mint)).size;
  console.log(
    `${label} net ${sol(r.netPnl)} SOL fills ${r.fills} coins ${r.mints} trips ${r.trips.length} ` +
    `tripCoins ${tripCoins} wins ${wins} dd ${r.maxDrawdown.toFixed(4)} rejected ${r.rejected} ` +
    `${JSON.stringify(r.rejectReasons)} failed ${r.failed}`,
  );
  if (process.argv.includes('--trips')) {
    for (const t of r.trips) console.log(' ', t.mint, t.open, t.close - t.open, sol(t.pnl));
  }
}

report('dev24h', ds);
if (process.argv.includes('--quarters')) {
  const slots = ds.batches.map((b: { slot: number }) => b.slot);
  const lo = Math.min(...slots);
  const span = Math.max(...slots) - lo;
  for (let q = 0; q < 4; q++) {
    const a = lo + Math.floor((span * q) / 4);
    const b = lo + Math.floor((span * (q + 1)) / 4);
    const batches = ds.batches.filter((x: { slot: number }) => x.slot >= a && x.slot < b);
    report(`q${q}6h`, { ...ds, batches, endSlot: b });
  }
}
