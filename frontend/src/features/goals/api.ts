import api from '../../utils/api';
import type { GoalRefundOption, GoalSource, GoalSpend, GoalSpendResult, SavingsGoal } from '../../types';

/** Paying from goals. Apart from `utils/api`, so what loads first does not carry it. */

/** A purchase typed by hand, on an account no bank feeds, paid from the goal. */
export const spendFromGoal = (goalId: number, data: {
  account_id: number; amount: number; description?: string; transaction_date: string; category_id?: number | null; sources?: GoalSource[];
}) => api.post<SavingsGoal>(`/savings-goals/${goalId}/spend`, data);
export const getArchivedGoals = () => api.get<SavingsGoal[]>('/savings-goals', { params: { archived: true } });
export const archiveGoal = (goalId: number) => api.post<SavingsGoal>(`/savings-goals/${goalId}/archive`);
export const restoreGoal = (goalId: number) => api.post<SavingsGoal>(`/savings-goals/${goalId}/restore`);
/** What the goal paid for, newest first. */
export const getGoalSpends = (goalId: number) => api.get<GoalSpend[]>(`/savings-goals/${goalId}/spends`);
/** Pay for a purchase already in the ledger. Without `amount`, all of it. */
export const payFromGoal = (goalId: number, data: { transaction_id: number; amount?: number; sources?: GoalSource[] }) =>
  api.post<GoalSpendResult>(`/savings-goals/${goalId}/spends`, data);
export const undoGoalSpend = (goalId: number, spendId: number) =>
  api.delete<GoalSpendResult>(`/savings-goals/${goalId}/spends/${spendId}`);
export const markGoalSpendReviewed = (goalId: number, spendId: number) =>
  api.post<GoalSpendResult>(`/savings-goals/${goalId}/spends/${spendId}/reviewed`);
/** Purchases a deposit could be a refund of. */
export const getRefundOptions = (transactionId: number) =>
  api.get<GoalRefundOption[]>(`/savings-goals/refund-options/${transactionId}`);
export const matchGoalRefund = (goalId: number, spendId: number, transactionId: number) =>
  api.post<GoalSpendResult>(`/savings-goals/${goalId}/spends/${spendId}/refunds`, { transaction_id: transactionId });
export const unmatchGoalRefund = (goalId: number, spendId: number, refundId: number) =>
  api.delete<GoalSpendResult>(`/savings-goals/${goalId}/spends/${spendId}/refunds/${refundId}`);
/** Stop holding cash for a card that is already paid, or start again. */
export const setGoalCardPaid = (goalId: number, cardAccountId: number, paid: boolean) =>
  api.post<SavingsGoal>(`/savings-goals/${goalId}/card-paid`, { card_account_id: cardAccountId, paid });
