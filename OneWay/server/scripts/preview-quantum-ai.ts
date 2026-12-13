import express from "express";
import os from "node:os";
import path from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { quantumAIRouter } from "../src/routes/quantumAI";

// Local preview only: never listen on a public/LAN interface with development auth.
if (process.env.NODE_ENV === "production") throw new Error("AI preview is development-only");
process.env.NODE_ENV = "development";
process.env.JWT_AUTH_REQUIRED = "false";
process.env.ONEWAY_AI_ENABLED = "true";
const localAI=path.join(os.homedir(),"Workspace/custom_ai_model_builder");
const python=path.join(os.homedir(),".oneway/document-runtime/bin/python");
const imageBin=path.join(localAI,"image/.venv/bin");
const snapshots=path.join(os.homedir(),".cache/huggingface/hub/models--black-forest-labs--FLUX.2-klein-4B/snapshots");
if(existsSync(python))process.env.ONEWAY_AI_DOCUMENT_PYTHON ||= python;
if(existsSync(path.join(imageBin,"mflux-generate-flux2")))process.env.ONEWAY_AI_IMAGE_BIN ||= imageBin;
if(existsSync(snapshots)){const model=readdirSync(snapshots).find(n=>existsSync(path.join(snapshots,n,"transformer")));if(model)process.env.ONEWAY_AI_IMAGE_MODEL_PATH ||= path.join(snapshots,model);}
const app = express();
app.use(express.json({ limit: "10mb" }));
app.use("/api/quantum-ai", quantumAIRouter());
app.listen(4318, "127.0.0.1", () => console.log("OneWay AI preview is ready on this Mac (port 4318)."));
