import { handleSeat, type SeatContext } from '../runtime';
export const config = { path: '/internal/reconcile' };
export default (request: Request, context: SeatContext) =>
  handleSeat(request, context);
