// Entrypoint: wires the sprint strategy (strategy.ts) to the vendored
// make.fun replay SDK shim (vendor/makefun-bot.ts, a copy of the kit's
// sdk/ts/makefun-bot.ts). The grader runs `node main.ts`; orders are decided
// per batch (hello / batch / orders / slot protocol, agent-fun/replay/v2).
import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

const strategy = new SprintStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
