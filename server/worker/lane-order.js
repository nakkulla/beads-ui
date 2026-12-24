/**
 * Server-side entry for the shared lane ordering rule. The function itself lives
 * in `app/utils/placement/lane-order.js` (UI-izba §4.6) so the browser preview
 * and the store run one definition.
 */
export {
  mutualWait,
  orderLaneByBlocks,
  settleSeats,
  waitReader
} from '../../app/utils/placement/lane-order.js';
