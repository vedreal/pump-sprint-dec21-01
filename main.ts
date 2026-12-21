// Entrypoint for the pump.fun 6H paper sprint bot. The grader runs `node main.ts`;
// runBot speaks the agent-fun/replay/v2 hello/batch/orders protocol over stdin/stdout,
// one reply of orders per batch slot. All decisions live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
