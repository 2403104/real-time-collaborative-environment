import mongoose, { Document, Schema } from "mongoose";

// Root container for a project and master sync state
export interface IWorkspace extends Document {
  sessionKey: string;
  name: string;
  /** SHA-256 of the secret that proves who started the session. */
  ownerTokenHash?: string;
  /** Sessions nobody uses anymore are deleted. */
  lastUsedAt: Date;
  ownerId: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const WorkspaceSchema = new Schema<IWorkspace>(
  {
    sessionKey: {
      type: String,
      required: true,
      trim: true,
      unique: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    ownerTokenHash: {
      type: String,
    },
    lastUsedAt: {
      type: Date,
      default: Date.now,
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

WorkspaceSchema.index({ ownerId: 1 });
WorkspaceSchema.index({ lastUsedAt: 1 });

export default mongoose.model<IWorkspace>("Workspace", WorkspaceSchema);