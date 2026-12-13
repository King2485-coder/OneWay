import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { startQuantumAIService } from "../src/services/quantumAIService";

const secret = process.env.ONEWAY_AI_GATEWAY_SECRET ?? "";
if (secret.length < 32) throw new Error("AI gateway authentication must be configured");
process.env.NODE_ENV = "production";
// AI enablement is explicit deployment configuration; never force it on here.
const localAI=path.join(os.homedir(),"Workspace/custom_ai_model_builder");
const python=path.join(os.homedir(),".oneway/document-runtime/bin/python");
const imageBin=path.join(localAI,"image/.venv/bin");
const snapshots=path.join(os.homedir(),".cache/huggingface/hub/models--black-forest-labs--FLUX.2-klein-4B/snapshots");
if(existsSync(python))process.env.ONEWAY_AI_DOCUMENT_PYTHON ||= python;
if(existsSync(path.join(imageBin,"mflux-generate-flux2")))process.env.ONEWAY_AI_IMAGE_BIN ||= imageBin;
if(existsSync(snapshots)){const model=readdirSync(snapshots).find(n=>existsSync(path.join(snapshots,n,"transformer")));if(model)process.env.ONEWAY_AI_IMAGE_MODEL_PATH ||= path.join(snapshots,model);}
// Reuse the reviewed production service rather than a separately maintained runtime.
startQuantumAIService();
