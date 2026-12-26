import path from "path";
import config from "../config";

/** The C++ piece tables that hold the text of all open files. Offsets are UTF-16 code units. */
interface Engine {
  openFile(sessionKey: string, fileId: string, filePath: string, content: string): void;
  closeFile(sessionKey: string, fileId: string): void;
  insert(sessionKey: string, fileId: string, offset: number, text: string): void;
  remove(sessionKey: string, fileId: string, offset: number, length: number): void;
  getBuffer(sessionKey: string, fileId: string): string;
}

const engine: Engine = require(path.resolve(__dirname, config.engine.path));

export default engine;
