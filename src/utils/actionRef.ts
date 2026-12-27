import { Types } from 'mongoose';
import { Conversation } from '../models/Conversation';

export interface ActionRef {
  conversationId: Types.ObjectId;
  messageIndex: number;
  actionIndex: number;
}

export type ActionRefResult =
  | { ok: true; ref: ActionRef | null }
  | { ok: false; status: 400 | 404; error: string };

const isIndex = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * Validates the optional (conversationId, messageIndex, actionIndex) triple sent with an action.
 * Indices must be non-negative integers that exist in the caller's stored conversation, so they are
 * never interpolated into an update path unchecked. Returns ref=null when none were supplied.
 */
export async function resolveActionRef(
  userId: Types.ObjectId,
  conversationId: unknown,
  messageIndex: unknown,
  actionIndex: unknown,
): Promise<ActionRefResult> {
  if (conversationId == null && messageIndex == null && actionIndex == null) return { ok: true, ref: null };
  if (typeof conversationId !== 'string' || !Types.ObjectId.isValid(conversationId)) {
    return { ok: false, status: 400, error: 'invalid conversationId' };
  }
  if (!isIndex(messageIndex) || !isIndex(actionIndex)) {
    return { ok: false, status: 400, error: 'messageIndex and actionIndex must be non-negative integers' };
  }

  const convo = await Conversation.findOne(
    { _id: new Types.ObjectId(conversationId), userId },
    { messages: 1 },
  ).lean();
  if (!convo) return { ok: false, status: 404, error: 'Conversation not found' };
  const action = convo.messages?.[messageIndex]?.actions?.[actionIndex];
  if (!action) return { ok: false, status: 400, error: 'messageIndex/actionIndex out of range' };

  return { ok: true, ref: { conversationId: new Types.ObjectId(conversationId), messageIndex, actionIndex } };
}

export async function markActionApplied(userId: Types.ObjectId, ref: ActionRef | null): Promise<void> {
  if (!ref) return;
  await Conversation.updateOne(
    { _id: ref.conversationId, userId },
    { $set: { [`messages.${ref.messageIndex}.actions.${ref.actionIndex}.applied`]: true } },
  );
}
