import { Response } from 'express';
import { Types } from 'mongoose';
import { CabinetItem } from '../models/CabinetItem';

export const CABINET_ITEM_NOT_FOUND = 'Cabinet item not found';

/**
 * Verifies that the cabinet item belongs to the caller.
 * When it does not (or does not exist) a 404 is sent and `false` is returned, so
 * "not yours" is indistinguishable from "not found". Callers must `return` on false.
 * The item id must already be a valid ObjectId (validate with Types.ObjectId.isValid first).
 */
export async function assertOwnsCabinetItem(
  userId: string | Types.ObjectId,
  itemId: string | Types.ObjectId,
  res: Response,
): Promise<boolean> {
  const owned = await CabinetItem.exists({
    _id: new Types.ObjectId(String(itemId)),
    userId: new Types.ObjectId(String(userId)),
  });
  if (!owned) {
    res.status(404).json({ success: false, data: null, error: CABINET_ITEM_NOT_FOUND });
    return false;
  }
  return true;
}
