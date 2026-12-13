import { parentPort } from 'node:worker_threads';
import { readHistoricalRollout } from './rollout.js';

parentPort?.on('message', (input) => {
  parentPort?.postMessage(readHistoricalRollout(input));
});
