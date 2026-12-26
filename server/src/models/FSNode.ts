import mongoose, { Document, Schema } from "mongoose";

// Represents a single file or folder. The tree is described by the paths.
export interface IFSNode extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name: string;
  type: "folder" | "file";
  path: string;
  /** Characters in the file, to limit how much a session can store. */
  size: number;
  createdAt: Date;
  updatedAt: Date;
}

const FSNodeSchema = new Schema<IFSNode>(
  {
    workspaceId: {
      type: Schema.Types.ObjectId,
      ref: "Workspace",
      required: true,
    },
    name: {
      type: String,
      required: true,
    },
    type: {
      type: String,
      enum: ["folder", "file"],
      trim: true,
    },
    path: {
      type: String,
      required: true,
    },
    size: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

// Lookup by path, by path prefix (folders) and of the whole workspace; prevents duplicates
FSNodeSchema.index({ workspaceId: 1, path: 1 }, { unique: true });

export default mongoose.model<IFSNode>("FSNode", FSNodeSchema);