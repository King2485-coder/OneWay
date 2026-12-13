import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { isPermissiveImageModel } from "./permissiveModels";
export function quantumAIToolSettings() {
  const python = process.env.ONEWAY_AI_DOCUMENT_PYTHON?.trim();
  const imageBin = process.env.ONEWAY_AI_IMAGE_BIN?.trim();
  const modelPath = process.env.ONEWAY_AI_IMAGE_MODEL_PATH?.trim();
  const worker=path.resolve(__dirname, "../../scripts/quantum-ai-worker.py");
  return { python, imageBin, modelPath, worker,
    root: path.resolve(process.env.ONEWAY_AI_WORKSPACE_DIR || path.join(os.homedir(), ".oneway", "private-ai-workspaces")),
    capabilities: { documents: Boolean(python && existsSync(python) && existsSync(worker)), websites: true,
      images: Boolean(python && imageBin && modelPath && isPermissiveImageModel(modelPath) && existsSync(worker) && existsSync(python) && existsSync(path.join(imageBin,"mflux-generate-flux2")) && existsSync(path.join(imageBin,"mflux-generate-flux2-edit")) && existsSync(modelPath)) } };
}
