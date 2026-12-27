import mongoose, { Document, Schema, Types } from 'mongoose';

export const SHARE_DEFAULT_DAYS = 30;
export const SHARE_MAX_DAYS = 90;

export interface ISharedStack extends Document {
  token: string;
  userId: Types.ObjectId;
  /** Links without expiresAt (created before #329) are treated as expired. */
  expiresAt?: Date;
  revokedAt?: Date | null;
  createdAt: Date;
}

const SharedStackSchema = new Schema<ISharedStack>(
  {
    token: { type: String, required: true, unique: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    expiresAt: { type: Date },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Mongo removes documents once expiresAt has passed.
SharedStackSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const SharedStack = mongoose.model<ISharedStack>('SharedStack', SharedStackSchema);
